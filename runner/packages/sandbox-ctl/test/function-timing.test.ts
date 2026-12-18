import { afterEach, expect, it, vi } from 'vitest';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import type { Config } from '@runbook/runner-shared/config';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import { FUNCTION_LIMITS, sourceDigest } from '@runbook/runner-shared/contracts/function';
import { KubernetesSandboxBackend } from '../src/kubernetes.ts';
import { sandboxService } from '../src/server.ts';

const config: Config = { role: 'sandbox-ctl', listen: { host: '127.0.0.1', port: 0 }, inboundTokens: {}, outboundTokens: {},
  urls: { vault: 'http://vault', gateway: 'http://gateway', api: 'http://api' } };
const runtime = { profile: 'python@3.12', release: '3.12.16', interpreter_path: '/usr/local/bin/python3' } as const;
const digest = 'sha256:' + 'a'.repeat(64);
const source = 'print("hello")';

function fixture(timeoutMs: number, deadlineMs: number) {
  const claims = {
    kind: 'capability', sub: 'step', runner_id: 'runner', group_id: 'group', project_id: 'project', claim_id: 'claim',
    generation: 1, exp: Math.floor(deadlineMs / 1000) + 3600, step_deadline_ms: deadlineMs, timeout_ms: timeoutMs,
    function: { protocol_version: 1, project_id: 'project', claim_id: 'claim', generation: 1, deadline_ms: deadlineMs,
      purpose: { kind: 'published', version_id: 'version' }, code_digest: sourceDigest(source),
      execution: { group_id: 'group', connections: {}, environment: { environment_id: 'builtin:python@3.12',
        environment_version: 1, profile: runtime.profile, release: runtime.release, image_digest: digest } } },
  } as unknown as GrantClaims;
  const verifier = { verifyCapability: async () => claims };
  const timeout_s = timeoutMs / 1000;
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url).pathname;
    if (path === '/internal/functions/environment') {
      return Response.json({ image: `registry.example/python@${digest}`, runtime, timeout_s: 300, egress: null, vcpu: 1 });
    }
    if (path === '/internal/compute/rates') return Response.json({ vcpu_per_second_usd: 0, gib_per_second_usd: 0, timeout_s });
    if (path === '/internal/ledger/reserve') return Response.json({ reservation_id: 'hold' });
    return new Response(null, { status: 204 });
  });
  return { claims, verifier, id: sandboxIdForClaim(claims) };
}

/** A Kubernetes backend whose pod waits `coldMs` for a node, then starts. */
function coldBackend(coldMs: number) {
  const backend = Object.create(KubernetesSandboxBackend.prototype) as KubernetesSandboxBackend;
  const calls: { timeoutMs: number; podStartedAt?: number }[] = [];
  Object.assign(backend, {
    allocateNetwork: async (id: string) => ({ id }),
    destroy: async () => undefined,
    async start(id: string, network: { id: string }, _size: string, provision: () => Promise<unknown>, timeoutMs: number,
      _claims: unknown, signal: AbortSignal, onRunning: (resources: { vcpu: number; gib: number }, at: number) => void) {
      const call: (typeof calls)[number] = { timeoutMs };
      calls.push(call);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, coldMs);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
      call.podStartedAt = Date.now();
      onRunning({ vcpu: 0.5, gib: 0.5 }, call.podStartedAt);
      await provision();
      return { id, containerId: 'uid', network, listener: { proxy_url: '', listener_secret: '', ca_pem: '' },
        resources: { vcpu: 0.5, gib: 0.5 }, startedAt: call.podStartedAt };
    },
  });
  return { backend, calls };
}

function create(service: ReturnType<typeof sandboxService>) {
  const route = service.routes.find((r) => r.method === 'POST' && r.path === '/internal/functions')!;
  return route.handle({ caller: 'worker', runnerId: 'runner', params: {},
    body: { capability: 'grant', source, stdin: JSON.stringify({ inputs: {}, operation: null }) } });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('gives a function its full timeout after a cold node, counted from when the pod starts', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const { verifier, id } = fixture(30_000, Date.now() + 600_000);
  const { backend, calls } = coldBackend(150_000);
  const service = sandboxService(backend, config, verifier, () => {}, { kubernetes: true });
  try {
    const created = create(service);
    await vi.advanceTimersByTimeAsync(150_000);
    await expect(created).resolves.toMatchObject({ status: 201, body: { sandbox_id: id } });
    // The pod's own lifetime is the run time, not what was left after the wait.
    expect(calls[0]!.timeoutMs).toBe(30_000);
    expect(service.live.get(id)!.function!.deadline).toBe(calls[0]!.podStartedAt! + 30_000);
  } finally {
    for (const entry of service.live.values()) clearTimeout(entry.timer);
  }
});

it('stops waiting for a node at the provisioning bound with a distinct error', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const { verifier } = fixture(30_000, Date.now() + 3_600_000);
  const { backend } = coldBackend(FUNCTION_LIMITS.provisionMs + 60_000);
  const service = sandboxService(backend, config, verifier, () => {}, { kubernetes: true });
  const created = create(service);
  const assertion = expect(created).rejects.toMatchObject({ status: 503, code: 'sandbox.provision_timeout' });
  await vi.advanceTimersByTimeAsync(FUNCTION_LIMITS.provisionMs);
  await assertion;
});

it('never runs past the core deadline, which still bounds provisioning and run time together', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const { verifier, id } = fixture(30_000, Date.now() + 160_000);
  const { backend } = coldBackend(150_000);
  const service = sandboxService(backend, config, verifier, () => {}, { kubernetes: true });
  try {
    const created = create(service);
    await vi.advanceTimersByTimeAsync(150_000);
    await expect(created).resolves.toMatchObject({ status: 201 });
    expect(service.live.get(id)!.function!.deadline).toBe(Date.now() + 10_000);
  } finally {
    for (const entry of service.live.values()) clearTimeout(entry.timer);
  }
});
