import { clientKind, inSpan } from '@runbook/runner-shared/telemetry';
import Docker from 'dockerode';
import { CapabilityVerifier } from '@runbook/runner-shared/capability';
import { loadConfig, required } from '@runbook/runner-shared/config';
import { createJsonServer } from '@runbook/runner-shared/http';
import { createLogger } from '@runbook/runner-shared/log';
import { DRAIN_TEARDOWN_MS, drainGraceMs } from '@runbook/runner-shared/drain';
import { drainSandboxes } from './drain.ts';
import { strandedSandboxes } from './reconcile.ts';
import { DockerSandboxBackend } from './docker.ts';
import { KubernetesApi } from './kubernetes-api.ts';
import { KubernetesSandboxBackend } from './kubernetes.ts';
import { sandboxIsolation, SandboxSetupError } from './kubernetes-template.ts';
import { computeClient } from './meter.ts';
import { functionEnvironmentLive, gatewayListenerAlive, liveGrant, startReaper } from './reaper.ts';
import { sandboxService } from './server.ts';
import { startupProbe } from './startup-probe.ts';

export async function requireDockerIsolation(docker: Pick<Docker, 'version' | 'info'>): Promise<void> {
  const [version, info] = await Promise.all([docker.version(), docker.info()]);
  const major = /^(\d+)\./.exec(version.Version)?.[1];
  if (major === undefined || Number(major) < 25) throw new Error('Docker Engine 25 or newer is required');
  const seccomp = (info.SecurityOptions as string[] | undefined)?.find((value) =>
    value.split(',').includes('name=seccomp'));
  if (!seccomp || seccomp.split(',').includes('profile=unconfined')) {
    throw new Error('Docker must have a confined seccomp profile enabled');
  }
}

export async function main(): Promise<void> {
  const config = loadConfig('sandbox-ctl');
  const graceMs = drainGraceMs();
  const image = required(process.env.RUNNER_SANDBOX_IMAGE, 'RUNNER_SANDBOX_IMAGE');
  const mode = process.env.RUNNER_SANDBOX_BACKEND ?? 'docker';
  if (mode !== 'docker' && mode !== 'kubernetes') throw new Error('invalid RUNNER_SANDBOX_BACKEND');
  const log = createLogger('sandbox-ctl');
  const { backend, localDigest } = mode === 'kubernetes'
    ? { localDigest: undefined, backend: await explained(log, () => new KubernetesSandboxBackend(KubernetesApi.inCluster(process.env.RUNNER_SANDBOX_NAMESPACE ?? 'runbook-sandboxes'),
      image, undefined, {
        priorityClassName: process.env.RUNNER_SANDBOX_PRIORITY_CLASS,
        isolation: sandboxIsolation(process.env.RUNNER_SANDBOX_ISOLATION),
        runtimeClassName: process.env.RUNNER_SANDBOX_RUNTIME_CLASS,
        ...sandboxScheduling(process.env.RUNNER_SANDBOX_NODE_SELECTOR, process.env.RUNNER_SANDBOX_TOLERATIONS),
        namePrefix: process.env.RUNNER_SANDBOX_NAME_PREFIX,
        serviceAccountName: process.env.RUNNER_SANDBOX_SERVICE_ACCOUNT,
        labels: sandboxLabels(process.env.RUNNER_SANDBOX_LABELS),
      })) }
    : await dockerBackend(image, config.dockerSocket!);
  const admissionPolicy = process.env.RUNNER_SANDBOX_ADMISSION_POLICY;
  if (backend instanceof KubernetesSandboxBackend) {
    if (backend.isolation === 'standard') {
      required(admissionPolicy, 'RUNNER_SANDBOX_ADMISSION_POLICY');
      log.warn('sandbox isolation is standard: sandboxes share the node kernel, use separate nodes for them', { isolation: backend.isolation });
    } else log.info('sandbox isolation is gvisor', { isolation: backend.isolation });
  }
  if (backend instanceof KubernetesSandboxBackend && admissionPolicy !== undefined) {
    await explained(log, () => backend.requireAdmission(required(admissionPolicy, 'RUNNER_SANDBOX_ADMISSION_POLICY')));
  }
  if (backend instanceof DockerSandboxBackend && process.env.RUNNER_DOCKER_STARTUP_PROBE === 'true') {
    // No API or health listener exists until both trusted launches pass.
    await startupProbe(backend, config);
  }
  const verifier = new CapabilityVerifier({ coreUrl: config.coreUrl!, ...(config.corePublicUrl && { issuer: config.corePublicUrl }), runnerIds: (config.runners ?? []).map(({ id }) => id) });
  const compute = computeClient(config);
  const seed = () => localDigest ? compute.seedEnvironment(localDigest) : Promise.resolve();
  await seed().catch(() => log.warn('default environment registration will retry'));
  const cleaned = new Set(await backend.removeOrphans());
  let slotFlush: Promise<void> | undefined;
  function flushSlots(): Promise<void> {
    slotFlush ??= flush().finally(() => { slotFlush = undefined; });
    return slotFlush;
  }
  async function flush() {
    const finished = await Promise.allSettled([...cleaned].map(async (id) => {
      await compute.releaseSlot(id);
      cleaned.delete(id);
    }));
    if (finished.some(({ status }) => status === 'rejected')) log.warn('sandbox slot release incomplete');
  }
  const service = sandboxService(backend, config, verifier, (id) => { cleaned.add(id); },
    { kubernetes: mode === 'kubernetes', environments: true, log });
  let reconciling: Promise<void> | undefined;
  function reconcileSlots(): Promise<void> {
    reconciling ??= strandedSandboxes(() => compute.unstoppedSandboxes(), () => backend.inventory(), (id) => service.owns(id))
      .then((ids) => {
        if (ids.length) log.warn('releasing slots of sandboxes missing from the runtime', { sandboxes: ids.length });
        ids.forEach((id) => cleaned.add(id));
      }, () => log.warn('sandbox slot reconciliation will retry'))
      .then(flushSlots)
      .finally(() => { reconciling = undefined; });
    return reconciling;
  }
  await reconcileSlots();
  let reaping = false;
  const orphanRetry = backend instanceof KubernetesSandboxBackend ? setInterval(() => {
    if (reaping) return;
    reaping = true;
    void backend.removeOrphans(service.owns)
      .then((ids) => ids.forEach((id) => cleaned.add(id)))
      .catch(() => log.error('sandbox orphan cleanup incomplete'))
      .finally(() => { reaping = false; });
  }, 15_000).unref() : undefined;
  const server = createJsonServer({ routes: service.routes, inboundTokens: config.inboundTokens, log });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listen.port, config.listen.host, resolve);
  });
  const slotRetry = setInterval(() => { void flushSlots(); }, 15_000).unref();
  const slotReconcile = setInterval(() => { void reconcileSlots(); }, 60_000).unref();
  const seedRetry = localDigest && setInterval(() => { void seed().catch(() => undefined); }, 60_000).unref();
  const grantIsLive = liveGrant(config, verifier);
  const stopReaper = startReaper(service.live, async (entry) =>
    (backend instanceof KubernetesSandboxBackend ? await backend.isRunning(entry.sandbox) : true) &&
    (!entry.function || await functionEnvironmentLive(() => compute.functionEnvironment(entry.capability),
      backend instanceof DockerSandboxBackend ? (image) => backend.requireLocalImage(image) : undefined)) &&
    await gatewayListenerAlive(config, entry).catch(() => true) && await grantIsLive(entry),
    service.destroy, () => log.error('sandbox teardown incomplete'));
  // Drain: running sandboxes keep their lease checks, slot flushes and API
  // until their steps end, for up to the worker's grace plus its teardown.
  let closing: Promise<void> | undefined;
  const stop = () => {
    closing ??= (async () => {
      if (service.busy()) log.info('sandbox controller draining', { sandboxes: service.busy(), grace_s: graceMs / 1000 });
      const { drained, destroyed, failed } = await drainSandboxes(service, graceMs + DRAIN_TEARDOWN_MS);
      if (!drained) log.warn('sandbox drain grace expired; tearing down running sandboxes', { sandboxes: destroyed });
      if (failed) log.error('sandbox teardown incomplete', { sandboxes: failed });
      stopReaper();
      clearInterval(slotRetry);
      clearInterval(slotReconcile);
      if (seedRetry) clearInterval(seedRetry);
      clearInterval(orphanRetry);
      await flushSlots();
      server.close();
    })();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

/** Logs a setup problem's own words. The entrypoint logs only an error's class. */
export async function explained<T>(log: Pick<ReturnType<typeof createLogger>, 'error'>, work: () => T | Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof SandboxSetupError) log.error(error.message);
    throw error;
  }
}

function stringMap(raw: string, name: string): Record<string, string> {
  const value: unknown = JSON.parse(raw);
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.values(value).some((entry) => typeof entry !== 'string')) {
    throw new Error(`${name} must be a JSON object with string values`);
  }
  return value as Record<string, string>;
}

const sandboxLabels = (raw = '{}') => stringMap(raw, 'RUNNER_SANDBOX_LABELS');

export function sandboxScheduling(nodeSelector?: string, tolerations?: string) {
  const list: unknown = tolerations === undefined ? undefined : JSON.parse(tolerations);
  if (list !== undefined && (!Array.isArray(list) || list.some((entry: { key?: unknown; value?: unknown } | null) =>
    typeof entry?.key !== 'string' || !entry.key || typeof entry.value !== 'string'))) {
    throw new Error('RUNNER_SANDBOX_TOLERATIONS must be a JSON array of keys and values');
  }
  return { ...(nodeSelector !== undefined && { nodeSelector: stringMap(nodeSelector, 'RUNNER_SANDBOX_NODE_SELECTOR') }),
    ...(list !== undefined && { tolerations: list as { key: string; value: string }[] }) };
}

async function dockerBackend(image: string, socketPath: string) {
  const gateway = required(process.env.RUNNER_GATEWAY_CONTAINER, 'RUNNER_GATEWAY_CONTAINER');
  const docker = new Docker({ socketPath });
  const dial = docker.modem.dial.bind(docker.modem);
  docker.modem.dial = (options, callback) => {
    if (!callback) return dial(options);
    let called = false;
    void inSpan('docker.api', () => new Promise<void>((resolve, reject) => {
      dial(options, (error, result) => {
        called = true;
        if (error) reject(error);
        else resolve();
        callback(error, result);
      });
    }), clientKind).catch((error: unknown) => {
      if (!called) callback(error instanceof Error ? error : new Error('Docker API failed'), null);
    });
  };
  await docker.ping().catch(() => { throw new Error('Docker is unreachable'); });
  await requireDockerIsolation(docker);
  const inspected = await docker.getImage(image).inspect().catch(() => { throw new Error('sandbox image is unavailable'); });
  const installLabel = process.env.RUNNER_DOCKER_INSTALL_ID;
  if (installLabel !== undefined && !/^[a-f0-9]{32}$/.test(installLabel)) throw new Error('Invalid Docker install ID');
  return { localDigest: inspected.Id, backend: new DockerSandboxBackend(docker, image, gateway, process.env.RUNNER_SANDBOX_SUBNET_POOL,
    installLabel && `runbook.install.${installLabel}`) };
}
