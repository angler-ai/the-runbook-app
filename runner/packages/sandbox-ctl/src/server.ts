import { isDeepStrictEqual } from 'node:util';
import { loadRedaction, redactValue } from '@runbook/runner-shared/redact';
import { parseExact, stringifyExact } from '@runbook/runner-shared/exact-json';
import { FUNCTION_LIMITS, FUNCTION_PROTOCOL, FUNCTION_RESOURCES, GKE_FUNCTION_RESOURCES, pinnedImage, sourceDigest,
  validProcessInput, validRuntime, wellFormedUtf8, type FunctionRuntime, type FunctionSandboxRequest } from '@runbook/runner-shared/contracts/function';
import { fetchWithTrace, inSpan, setLabels } from '@runbook/runner-shared/telemetry';
import { randomUUID } from 'node:crypto';
import { CREDENTIAL_PLACEHOLDER_PREFIX, isCredentialFile, MAX_GENERIC_SECRET_BYTES } from '@runbook/runner-shared/credential-source';
import { sandboxIdForClaim, type CapabilityVerifier } from '@runbook/runner-shared/capability';
import type { Config } from '@runbook/runner-shared/config';
import type { CreateSandboxRequest, ExecRequest, SandboxListenerResponse } from '@runbook/runner-shared/contracts/internal';
import { HttpError, type Route, type RouteContext } from '@runbook/runner-shared/http';
import type { Logger } from '@runbook/runner-shared/log';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import { type DockerSandbox, DockerSandboxBackend, type SandboxNetwork } from './docker.ts';
import { KubernetesSandboxBackend } from './kubernetes.ts';
import { enforceKubernetesProbe } from './kubernetes-probe.ts';
import { isIPv4 } from 'node:net';
import { computeClient, type ComputeHold } from './meter.ts';
import { enforceProbe } from './probe.ts';
import { SIZES } from './template.ts';
import { continuesOperation, refreshedGrant } from './reaper.ts';

const unavailable = () => new HttpError(503, 'sandbox.unavailable', 'sandbox operation unavailable');
const gone = () => new HttpError(410, 'sandbox.gone', 'sandbox container is gone');
const missing = () => new HttpError(404, 'sandbox.not_found', 'sandbox unavailable');

export interface RunningSandbox {
  sandbox: DockerSandbox;
  capability: string;
  claims: GrantClaims;
  meter: ComputeHold;
  started: number;
  fenced?: boolean;
  stopped?: number;
  stoppedAt?: number;
  timer: NodeJS.Timeout;
  function?: { runtime: FunctionRuntime; stdin?: string; deadline: number; signal: AbortSignal };
  setup?: { script: string; timeout: number; state: 'pending' | 'running' | 'done' | 'failed' };
}

export function sandboxService(backend: DockerSandboxBackend | KubernetesSandboxBackend, config: Config,
  verifier: Pick<CapabilityVerifier, 'verifyCapability'>, onDestroyed: (id: string) => void = () => {},
  options: { kubernetes?: boolean; environments?: boolean; log?: Pick<Logger, 'info'> } = {}) {
  const compute = computeClient(config);
  const live = new Map<string, RunningSandbox>();
  const creating = new Map<string, AbortController>();
  const deleting = new Map<string, Promise<void>>();
  let closing = false;

  function beginCreation(id: string) {
    if (closing) throw new HttpError(503, 'sandbox.shutting_down', 'sandbox controller shutting down');
    if (live.has(id) || creating.has(id)) throw new HttpError(409, 'sandbox.exists', 'sandbox already exists');
    const creation = new AbortController();
    creating.set(id, creation);
    return creation;
  }

  async function gateway(method: 'POST' | 'DELETE', path: string, body: object) {
    try {
      return await fetchWithTrace(`${config.urls.gateway}/internal/sandboxes${path}`, {
        method, headers: { 'content-type': 'application/json', authorization: `Bearer ${config.outboundTokens.gateway}` },
        body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(4000),
      });
    } catch {
      throw unavailable();
    }
  }

  async function deleteListener(id: string, capability: string) {
    const reply = await gateway('DELETE', `/${id}`, { capability });
    if (!reply.ok && reply.status !== 404 && reply.status !== 401) throw unavailable();
  }

  function destroy(entry: RunningSandbox): Promise<void> {
    const { id, network, resources } = entry.sandbox;
    const existing = deleting.get(id);
    if (existing) return existing;
    entry.fenced = true;
    const task = (async () => {
      const removing = performance.now();
      // Revoke the listener even if the pod API cannot delete the sandbox.
      const [removal, listener] = await Promise.allSettled([
        backend.destroy(id, network),
        entry.function && !entry.sandbox.listener.proxy_url ? Promise.resolve() : deleteListener(id, entry.capability),
      ]);
      if (removal.status === 'rejected' && entry.stopped === undefined) throw removal.reason;
      const remove_ms = Math.round(performance.now() - removing);
      clearTimeout(entry.timer);
      entry.stopped ??= Math.floor(performance.now());
      entry.stoppedAt ??= Date.now();
      await Promise.all([
        entry.meter.settle(entry.stopped - entry.started, resources),
        compute.sandbox(id, 'stopped', entry.stoppedAt),
      ]);
      if (removal.status === 'rejected') throw removal.reason;
      if (listener.status === 'rejected') throw listener.reason;
      live.delete(id);
      onDestroyed(id);
      options.log?.info('sandbox stopped', { step_run_id: entry.claims.sub, remove_ms,
        ms: Math.round(performance.now() - removing) });
    })().finally(() => deleting.delete(id));
    deleting.set(id, task);
    return task;
  }

  async function discardCreation(id: string, network: SandboxNetwork | undefined, listenerRequested: boolean,
    capability: string, hold: ComputeHold | undefined, started: number | undefined, resources: DockerSandbox['resources']) {
    const removed = !network || await backend.destroy(id, network).then(() => true, () => false);
    if (listenerRequested) await deleteListener(id, capability).catch(() => undefined);
    // An uncertain launch or teardown keeps the hold for reconciliation.
    // Only a confirmed non-start can free it for another creation.
    if (hold && removed) {
      await (started === undefined ? hold.release()
        : hold.settle(Math.floor(performance.now()) - started, resources)).catch(() => undefined);
    }
  }

  async function verify(id: string | undefined, capability: unknown) {
    if (typeof capability !== 'string') throw new HttpError(401, 'capability.invalid', 'the step capability is invalid');
    const claims = await verifier.verifyCapability(capability);
    setLabels({ project: claims.project_id, step_run: claims.sub });
    if (id !== undefined && id !== sandboxIdForClaim(claims)) throw missing();
    return { capability, claims };
  }

  async function forRoute(ctx: RouteContext, forWork = false, checkRetry = false) {
    const { id } = ctx.params;
    const { capability } = await verify(id, ctx.request?.headers['x-runbook-capability']);
    if (creating.has(id ?? '')) throw new HttpError(409, 'sandbox.creating', 'sandbox creation in progress');
    const entry = live.get(id ?? '');
    if (!entry && checkRetry && !deleting.has(id ?? '')) {
      if (closing) throw new HttpError(503, 'sandbox.shutting_down', 'sandbox controller shutting down');
      if ((await compute.rates(capability)).exclusive_compute === true) {
        throw new HttpError(410, 'sandbox.retry_available', 'sandbox absent, exclusive retry supported');
      }
    }
    if (!entry || deleting.has(id ?? '') || (forWork && entry.fenced)) throw forWork ? gone() : missing();
    return entry;
  }

  async function withSandbox<T>(ctx: RouteContext, operation: (sandbox: DockerSandbox, signal?: AbortSignal) => Promise<T>) {
    const entry = await forRoute(ctx, true);
    if (entry.function) throw missing();
    if (entry.setup && entry.setup.state !== 'done') throw new HttpError(409, 'sandbox.setup_required', 'sandbox setup is incomplete');
    try {
      return await operation(entry.sandbox, options.kubernetes ? ctx.request?.signal : undefined);
    } catch (error) {
      if (error instanceof HttpError && error.code === 'sandbox.gone') {
        entry.stopped ??= Math.floor(performance.now());
        entry.stoppedAt ??= Date.now();
        await destroy(entry).catch(() => undefined);
      }
      throw error;
    }
  }

  // The Anthropic coordinator runs a self-hosted session's built-in tools here (design §6.3).
  const callers = ['worker', 'anthropic'] as const;
  const routes: Route[] = [{
    method: 'POST', path: '/internal/sandboxes', callers,
    handle: ({ body, request, caller }) => inSpan('sandbox.create', async () => {
      const input = body as Partial<CreateSandboxRequest> | undefined;
      const retry = caller === 'worker' && input?.retry === true;
      let { claims, capability } = await verify(undefined, retry ? request?.headers['x-runbook-capability'] : input?.capability);
      if (claims.function) throw missing();
      const environment = options.environments ? await compute.environment(capability) : undefined;
      const image = environment?.image ?? backend.image;
      if (!input?.size || !Object.hasOwn(SIZES, input.size) || input.image !== image ||
          (environment && input.size !== environment.size)) {
        throw new HttpError(422, 'sandbox.invalid_template', 'invalid sandbox template');
      }
      const id = sandboxIdForClaim(claims);
      const creation = beginCreation(id);
      const signal = request?.signal
        ? AbortSignal.any([creation.signal, request.signal]) : creation.signal;
      let network: SandboxNetwork | undefined;
      let listenerRequested = false;
      let hold: ComputeHold | undefined;
      let started: number | undefined;
      let resources: DockerSandbox['resources'];
      let entry: RunningSandbox | undefined;
      try {
        if (environment?.custom && backend instanceof DockerSandboxBackend) await backend.requireLocalImage(image);
        network = await backend.allocateNetwork(id);
        signal.throwIfAborted();
        if (!options.kubernetes && !network.gatewayAddress) throw unavailable();
        // The gateway makes the credential variables: placeholders it
        // recognizes, or a real value where a project admin allowed it.
        let credentialEnv: Record<string, string> | undefined;
        let awsEnv: Record<string, string> | undefined;
        const variables = environment?.credential_variables;
        const provision = async () => {
          listenerRequested = true;
          const reply = await gateway('POST', '', {
            sandbox_id: id, capability, listen_host: network!.gatewayAddress, ...(variables?.length && { variables }),
          });
          if (!reply.ok) throw unavailable();
          const listener = await reply.json() as SandboxListenerResponse;
          const proxy = new URL(listener.proxy_url);
          if (proxy.protocol !== 'http:' || (options.kubernetes
            ? !isIPv4(proxy.hostname) || Number(proxy.port) < 20000 || Number(proxy.port) > 29999
            : proxy.hostname !== network!.gatewayAddress) || proxy.username || proxy.password ||
            !proxy.port || !listener.listener_secret || !listener.ca_pem) throw unavailable();
          for (const env of [listener.env, listener.aws_env]) {
            if (env !== undefined && (typeof env !== 'object' || env === null ||
                Object.values(env).some((value) => typeof value !== 'string'))) throw unavailable();
          }
          credentialEnv = listener.env;
          awsEnv = listener.aws_env;
          const { proxy_url, listener_secret, ca_pem } = listener;
          return { proxy_url, listener_secret, ca_pem };
        };
        const dockerListener = options.kubernetes ? undefined : await provision();
        const rates = await compute.rates(capability);
        // Autopilot can adjust requests. Reserve the maximum footprint
        // allowed by the sandbox admission policy before creating a pod.
        const estimate = options.kubernetes ? SIZES.large : undefined;
        const admission = await compute.reserve(capability, input.size, rates, estimate,
          caller === 'anthropic' ? 'anthropic' : 'worker', retry);
        if ('level' in admission) {
          await backend.destroy(id, network);
          if (listenerRequested) await deleteListener(id, capability);
          return { status: 402, body: admission };
        }
        hold = admission;
        signal.throwIfAborted();
        const sandbox = backend instanceof KubernetesSandboxBackend
          ? await backend.start(id, network, input.size, async () => {
            signal.throwIfAborted();
            if (claims.exp * 1000 - Date.now() < 15_000) {
              const fresh = await refreshedGrant(config, verifier, claims);
              if (!fresh) throw gone();
              ({ claims, capability } = fresh);
            }
            return provision();
          }, hold.timeoutMs, claims, signal, (admitted, at) => {
            resources = admitted;
            started = Math.floor(performance.now()) - Math.max(0, Date.now() - at);
            if (admitted.vcpu > SIZES.large.vcpu || admitted.gib > SIZES.large.gib) throw unavailable();
          }, image)
          : await backend.start(id, network, input.size, dockerListener!, hold.timeoutMs, image,
            { custom: environment?.custom, setup: Boolean(environment?.setup),
              onStarted: () => { started = Math.floor(performance.now()); } });
        started ??= Math.floor(performance.now());
        const startedAt = sandbox.startedAt ?? Date.now();
        const timer = setTimeout(() => {
          const current = live.get(id);
          if (current) void destroy(current).catch(() => undefined);
        }, Math.max(0, hold.timeoutMs - (performance.now() - started))).unref();
        const running: RunningSandbox = { sandbox, capability, claims, meter: hold, started, timer };
        if (environment?.setup) running.setup = { script: environment.setup, timeout: environment.setup_timeout_s, state: 'pending' };
        entry = running;
        live.set(id, running);
        await compute.sandbox(id, 'started', startedAt);
        signal.throwIfAborted();
        if (options.kubernetes) {
          await enforceKubernetesProbe((command) => sandbox.customImage && backend instanceof KubernetesSandboxBackend
            ? backend.customProbe(sandbox, signal) : backend.exec(sandbox, command, signal),
            () => compute.alert(capability), signal);
        } else {
          await enforceProbe((command) => sandbox.customImage && backend instanceof DockerSandboxBackend
            ? backend.customProbe(sandbox, network?.bridgeGateway) : backend.exec(sandbox, command),
            () => destroy(running), () => compute.alert(capability), network.bridgeGateway);
        }
        signal.throwIfAborted();
        if (!live.has(id)) throw missing();
        for (const variable of variables ?? []) {
          if (!variable.file) continue;
          const value = credentialEnv?.[variable.name];
          if (!isCredentialFile(variable.file) || !value || Buffer.byteLength(value) > MAX_GENERIC_SECRET_BYTES ||
              value.startsWith(CREDENTIAL_PLACEHOLDER_PREFIX)) throw unavailable();
          await backend.writeCredentialFile(sandbox, variable.file, value, signal);
        }
        // The environment's own variables win, e.g. another AWS_REGION.
        if (awsEnv) sandbox.env = awsEnv;
        if (environment) {
          const names = variables
            ? variables.filter(({ file }) => !file).map(({ name }) => name)
            : environment.credential_names;
          sandbox.env = {
            ...awsEnv,
            ...environment.env,
            ...Object.fromEntries(names.flatMap((name) => {
              if (credentialEnv && Object.hasOwn(credentialEnv, name)) return [[name, credentialEnv[name]!]];
              // Only proxy-capable variables get a compatibility placeholder.
              return environment.credential_names.includes(name) ? [[name, `${CREDENTIAL_PLACEHOLDER_PREFIX}${randomUUID()}`]] : [];
            })),
          };
        }
        await compute.sandbox(id, 'ready');
        signal.throwIfAborted();
        if (!live.has(id)) throw gone();
        return { status: 201, body: { sandbox_id: id } };
      } catch (error) {
        if (entry && live.has(id)) await destroy(entry).catch(() => undefined);
        if (!entry) await discardCreation(id, network, listenerRequested, capability, hold, started, resources);
        throw error instanceof HttpError ? error : unavailable();
      } finally {
        creating.delete(id);
      }
    }),
  }, {
    method: 'POST', path: '/internal/sandboxes/{id}/renew', callers,
    async handle(ctx) {
      // Ordinary lease renewals must still receive sandbox.gone.
      const checkRetry = ctx.caller === 'worker' && (ctx.body as { check_retry?: boolean } | undefined)?.check_retry === true;
      const entry = await forRoute(ctx, true, checkRetry);
      const { sandbox } = entry;
      const fresh = await verify(sandbox.id, ctx.request?.headers['x-runbook-capability']);
      // A confirmed keyed write adds provider_ref to the operation; the sandbox lives on.
      if (!isDeepStrictEqual(entry.claims.function, fresh.claims.function) || !continuesOperation(entry.claims.operation, fresh.claims.operation)) throw gone();
      if (entry.function && !sandbox.listener.proxy_url) {
        Object.assign(entry, fresh);
        return { status: 204 };
      }
      const reply = await gateway('POST', `/${sandbox.id}/renew`, { capability: fresh.capability });
      if (reply.status === 404) {
        await destroy(entry).catch(() => undefined);
        throw gone();
      }
      if (!reply.ok) throw unavailable();
      if (live.get(sandbox.id) !== entry || entry.fenced || deleting.has(sandbox.id)) throw missing();
      Object.assign(entry, fresh);
      return { status: 204 };
    },
  }, {
    method: 'POST', path: '/internal/sandboxes/{id}/setup', callers,
    async handle(ctx) {
      const entry = await forRoute(ctx, true);
      if (entry.function) throw missing();
      const setup = entry.setup;
      if (!setup || setup.state !== 'pending') throw new HttpError(409, 'sandbox.setup_unavailable', 'sandbox setup unavailable');
      setup.state = 'running';
      try {
        const timeoutMs = Math.min(setup.timeout * 1000,
          Math.floor(entry.meter.timeoutMs - (performance.now() - entry.started)));
        if (timeoutMs <= 0) throw new HttpError(408, 'sandbox.exec_timeout', 'sandbox execution timed out');
        const result = await backend.exec(entry.sandbox, {
          argv: ['/bin/bash', '--noprofile', '--norc', '-s'], stdin: setup.script, cwd: '/workspace',
          timeout_s: timeoutMs / 1000,
          return_partial: true,
        }, ctx.request?.signal, true);
        setup.state = result.exit_code === 0 && !result.timed_out ? 'done' : 'failed';
        if (setup.state === 'failed') await destroy(entry).catch(() => undefined);
        return { body: result };
      } catch (error) {
        await destroy(entry).catch(() => undefined);
        throw error;
      } finally {
        if (setup.state === 'running') setup.state = 'failed';
      }
    },
  }, {
    method: 'POST', path: '/internal/sandboxes/{id}/exec', callers,
    async handle(ctx) {
      if (!ctx.body || typeof ctx.body !== 'object') throw new HttpError(422, 'sandbox.invalid_exec', 'invalid sandbox execution request');
      return { body: await withSandbox(ctx, (sandbox, signal) => backend.exec(sandbox, ctx.body as ExecRequest, signal)) };
    },
  }, {
    method: 'GET', path: '/internal/sandboxes/{id}/files/*', callers,
    async handle(ctx) {
      return { body: await withSandbox(ctx, (sandbox, signal) => backend.read(sandbox, ctx.params['*'] ?? '', signal)) };
    },
  }, {
    method: 'PUT', path: '/internal/sandboxes/{id}/files/*', callers,
    async handle(ctx) {
      const content = (ctx.body as { content?: unknown } | null)?.content;
      if (typeof content !== 'string') throw new HttpError(422, 'sandbox.invalid_file', 'invalid workspace content');
      await withSandbox(ctx, (sandbox, signal) => backend.write(sandbox, ctx.params['*'] ?? '', content, signal));
      return { status: 204 };
    },
  }, {
    method: 'DELETE', path: '/internal/sandboxes/{id}', callers,
    async handle(ctx) {
      const id = ctx.params.id ?? '';
      await verify(id, ctx.request?.headers['x-runbook-capability']);
      creating.get(id)?.abort();
      const entry = await forRoute(ctx);
      await inSpan('sandbox.destroy', () => destroy(entry));
      return { status: 204 };
    },
  }, {
    method: 'GET', path: '/internal/functions/capabilities', callers: ['worker'],
    async handle() {
      const installed = (await compute.functionCatalog()).slice(0, 128);
      const catalog = await Promise.all(installed.map(async ({ image, runtime: _runtime, timeout_s: _timeout, egress: _egress, vcpu: _vcpu, ...entry }) => {
        if (entry.status === 'retired' || !(backend instanceof DockerSandboxBackend)) return entry;
        const approved = await backend.requireLocalImage(image).then(() => true, () => false);
        return approved ? entry : { ...entry, status: 'missing' as const };
      }));
      return { body: { protocol_version: FUNCTION_PROTOCOL,
        ...(backend instanceof KubernetesSandboxBackend && { sandbox_isolation: backend.isolation }), catalog, environments: catalog
        .filter(({ status }) => status === 'available' || status === 'deprecated').map(({ pin }) => pin) } };
    },
  }, {
    method: 'POST', path: '/internal/functions', callers: ['worker'], maxBodyBytes: 1024 * 1024,
    async handle({ request, body, runnerId }) {
      const input = body as Partial<FunctionSandboxRequest> | undefined;
      const retry = input?.retry === true;
      let { claims, capability } = await verify(undefined, retry ? request?.headers['x-runbook-capability'] : input?.capability);
      const fn = claims.function;
      if (!fn || (runnerId && claims.runner_id !== runnerId)) throw missing();
      if (typeof input?.source !== 'string' || !wellFormedUtf8(input.source) ||
          Buffer.byteLength(input.source) > FUNCTION_LIMITS.source || sourceDigest(input.source) !== fn.code_digest ||
          typeof input.stdin !== 'string' || Buffer.byteLength(input.stdin) > FUNCTION_LIMITS.stdin) {
        throw new HttpError(422, 'sandbox.function_invalid', 'invalid function input or artifact digest');
      }
      let processInput: unknown;
      try { processInput = JSON.parse(input.stdin); } catch { /* Invalid JSON below. */ }
      if (!validProcessInput(processInput) ||
        !isDeepStrictEqual((processInput as { operation: unknown }).operation, claims.operation ?? null)) {
        throw new HttpError(422, 'sandbox.function_invalid', 'invalid function input');
      }
      const timeout = () => new HttpError(408, 'sandbox.exec_timeout', 'function deadline elapsed');
      const startWall = Date.now();
      const received = performance.now();
      let reserved = received;
      let running: number | undefined;
      // The step's timeout is run time, counted from when the sandbox starts
      // on a node. Waiting for a node is bounded by provisionMs instead. The
      // core's signed deadline (fn.deadline_ms) caps both.
      const runMs = Math.min(FUNCTION_LIMITS.timeoutMs, claims.timeout_ms ?? FUNCTION_LIMITS.defaultTimeoutMs);
      const absolute = Math.min(fn.deadline_ms, startWall + FUNCTION_LIMITS.provisionMs + runMs);
      if (absolute <= startWall) throw timeout();
      const id = sandboxIdForClaim(claims);
      const deadline = AbortSignal.timeout(absolute - startWall);
      const creation = beginCreation(id);
      const signal = AbortSignal.any([creation.signal, deadline, ...(request?.signal ? [request.signal] : [])]);
      let network: SandboxNetwork | undefined;
      let listenerRequested = false;
      let hold: ComputeHold | undefined;
      let entry: RunningSandbox | undefined;
      let started: number | undefined;
      let resources: DockerSandbox['resources'];
      const window = new AbortController();
      let windowTimer: NodeJS.Timeout | undefined;
      try {
        const [environment, rates] = await Promise.all([compute.functionEnvironment(capability), compute.rates(capability)]);
        const { image, runtime } = environment;
        const pin = fn.execution.environment;
        if (!pinnedImage.test(image) || !image.endsWith(`@${pin.image_digest}`) || !validRuntime(runtime) ||
          runtime.profile !== pin.profile || runtime.release !== pin.release) throw unavailable();
        if (backend instanceof DockerSandboxBackend) await backend.requireLocalImage(image);
        const runLimit = Math.min(runMs, environment.timeout_s * 1000, rates.timeout_s * 1000);
        // The sandbox's own lifetime, also used for its activeDeadlineSeconds
        // and compute hold; both count from the start on a node.
        const allowance = Math.min(runLimit, fn.deadline_ms - Date.now());
        if (allowance <= 0) throw timeout();
        let runDeadline = Math.min(fn.deadline_ms, Date.now() + runLimit);
        const provisioning = new HttpError(503, 'sandbox.provision_timeout', 'the function sandbox did not start in time');
        windowTimer = setTimeout(() => window.abort(provisioning),
          Math.max(0, Math.min(FUNCTION_LIMITS.provisionMs, fn.deadline_ms - Date.now()))).unref();
        const startRun = (at: number) => {
          runDeadline = Math.min(fn.deadline_ms, at + runLimit);
          clearTimeout(windowTimer);
          windowTimer = setTimeout(() => window.abort(timeout()), Math.max(0, runDeadline - Date.now())).unref();
        };
        const bounded = AbortSignal.any([signal, window.signal]);
        if (![0.5, 1].includes(environment.vcpu)) throw unavailable();
        const profile = options.kubernetes ? GKE_FUNCTION_RESOURCES : { ...FUNCTION_RESOURCES, vcpu: environment.vcpu };
        const reservation = await compute.reserve(capability, 'small', { ...rates, timeout_s: allowance / 1000 }, profile, 'function', retry);
        if ('level' in reservation) return { status: 402, body: reservation };
        hold = reservation;
        reserved = performance.now();
        bounded.throwIfAborted();
        // Invocation source reads use the same authenticated listener as
        // connections. The core checks the reviewed source grant on each read.
        const needsListener = fn.purpose.kind === 'invocation' || Object.keys(fn.execution.connections).length > 0;
        network = needsListener || options.kubernetes ? await backend.allocateNetwork(id) : { id: 'none' };
        const provision = async (): Promise<SandboxListenerResponse> => {
          running = performance.now();
          bounded.throwIfAborted();
          if (claims.exp * 1000 - Date.now() < 15_000) {
            const fresh = await refreshedGrant(config, verifier, claims);
            if (!fresh) throw gone();
            ({ claims, capability } = fresh);
          }
          if (!needsListener) return { proxy_url: '', listener_secret: '', ca_pem: '' };
          if (!options.kubernetes && !network!.gatewayAddress) throw unavailable();
          listenerRequested = true;
          const reply = await gateway('POST', '', { sandbox_id: id, capability, listen_host: network!.gatewayAddress, function_egress: environment.egress });
          if (!reply.ok) throw unavailable();
          const listener = await reply.json() as SandboxListenerResponse;
          const proxy = new URL(listener.proxy_url);
          if (proxy.protocol !== 'http:' || proxy.username || proxy.password || proxy.search || proxy.hash || proxy.pathname !== '/' ||
            !isIPv4(proxy.hostname) || !proxy.port || !listener.listener_secret || listener.env !== undefined ||
            (options.kubernetes ? Number(proxy.port) < 20000 || Number(proxy.port) > 29999
              : proxy.hostname !== network!.gatewayAddress)) throw unavailable();
          return listener;
        };
        const stage = { source: input.source, runtime };
        const resourcesStarted = (admitted: NonNullable<DockerSandbox['resources']>, at: number) => {
          resources = admitted;
          started = Math.floor(performance.now()) - Math.max(0, Date.now() - at);
          startRun(Math.min(at, Date.now()));
          if (admitted.vcpu > profile.vcpu || admitted.gib > profile.gib) throw unavailable();
        };
        // Docker has no node to wait for: the run starts with the container.
        if (!(backend instanceof KubernetesSandboxBackend)) startRun(Date.now());
        const sandbox = backend instanceof KubernetesSandboxBackend
          ? await backend.start(id, network, 'small', provision, allowance, claims, bounded, resourcesStarted, image, stage)
          : await backend.startFunction(id, network, image, stage, allowance, await provision(), bounded, profile);
        started ??= Math.floor(performance.now());
        clearTimeout(windowTimer);
        if (Date.now() >= runDeadline) throw timeout();
        const timer = setTimeout(() => {
          const current = live.get(id);
          if (current) void destroy(current).catch(() => undefined);
        }, Math.max(0, runDeadline - Date.now())).unref();
        entry = { sandbox, capability, claims, meter: hold, started, timer,
          function: { runtime, stdin: input.stdin, deadline: runDeadline, signal: AbortSignal.timeout(Math.max(1, runDeadline - Date.now())) } };
        live.set(id, entry);
        await compute.sandbox(id, 'started', sandbox.startedAt);
        await compute.sandbox(id, 'ready');
        bounded.throwIfAborted();
        const ready = performance.now();
        options.log?.info('function sandbox ready', { step_run_id: claims.sub, reserve_ms: Math.round(reserved - received),
          start_ms: Math.round((running ?? ready) - reserved), check_ms: Math.round(ready - (running ?? ready)),
          ms: Math.round(ready - received) });
        return { status: 201, body: { sandbox_id: id } };
      } catch (error) {
        if (entry) await destroy(entry).catch(() => undefined);
        else await discardCreation(id, network, listenerRequested, capability, hold, started, resources);
        throw Date.now() >= absolute ? timeout() : window.signal.reason instanceof HttpError ? window.signal.reason
          : error instanceof HttpError ? error : unavailable();
      } finally {
        clearTimeout(windowTimer);
        creating.delete(id);
      }
    },
  }, {
    method: 'POST', path: '/internal/sandboxes/{id}/function', callers: ['worker'],
    async handle(ctx) {
      const entry = await forRoute(ctx, true);
      const fn = entry.function;
      if (!fn || !entry.claims.function || (ctx.runnerId && ctx.runnerId !== entry.claims.runner_id) || fn.stdin === undefined) throw missing();
      const stdin = fn.stdin;
      delete fn.stdin;
      const timeoutMs = fn.deadline - Date.now();
      const timedOut = () => new HttpError(408, 'sandbox.exec_timeout', 'function deadline elapsed');
      const signal = AbortSignal.any([fn.signal, ...(ctx.request?.signal ? [ctx.request.signal] : [])]);
      try {
        if (timeoutMs <= 0) throw timedOut();
        const result = await backend.runFunction(entry.sandbox, fn.runtime, stdin, timeoutMs, signal);
        // Scrub the transport credential even if a broker error echoes it.
        const secret = entry.sandbox.listener.listener_secret;
        if (secret) {
          const redaction = await loadRedaction();
          const redact = (text: string) => redaction.redact(text, [secret]);
          // Redact complete values to preserve JSON quoting and schema types.
          if (result.stdout) {
            try {
              // Exact parsing keeps integers past 2^53 unchanged.
              const parsed = parseExact(result.stdout);
              const clean = redactValue(parsed, redact, 0, true);
              // The worker fails a step whose outputs were redacted, as it does
              // for the gateway's redaction. A worker that predates the flag ignores it.
              if (!isDeepStrictEqual(parsed, clean)) result.stdout_redacted = true;
              result.stdout = stringifyExact(clean);
            } catch {
              result.stdout = '';
            }
          }
          result.stderr = redact(result.stderr);
        }
        return { body: result };
      } catch (error) {
        await destroy(entry).catch(() => undefined);
        if (Date.now() >= fn.deadline) throw timedOut();
        throw error instanceof HttpError ? error : unavailable();
      }
    },
  }];
  return { routes, live, destroy, stopCreating() { closing = true; }, busy: () => live.size + creating.size, owns: (id: string, uid?: string) => {
    const entry = live.get(id);
    return entry ? uid === undefined || uid === entry.sandbox.containerId : creating.has(id);
  } };
}
