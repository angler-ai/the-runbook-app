import { inSpan, withStep } from '@runbook/runner-shared/telemetry';
import { CapabilityVerifier } from '@runbook/runner-shared/capability';
import { loadConfig, required } from '@runbook/runner-shared/config';
import { loadRedaction } from '@runbook/runner-shared/redact';
import { createJsonServer } from '@runbook/runner-shared/http';
import { CoreError } from '@runbook/runner-shared/core-client';
import { createLogger, errorFields } from '@runbook/runner-shared/log';
import { admissionLoop } from '@runbook/runner-shared/agent/admission';
import { drainGraceMs } from '@runbook/runner-shared/drain';
import { runClaim } from '@runbook/runner-shared/agent/claim';
import { claimExecutor } from './execute.ts';
import { InternalError, workerClients } from './clients.ts';

// Our HTTP clients construct safe messages. Never forward arbitrary driver errors
// or response bodies, which can include credentials.
export function workerFailure(error: unknown) {
  const fields = errorFields(error);
  if (error instanceof InternalError || error instanceof CoreError) {
    return { ...fields, status: error.status, code: error.code ?? 'runner.request_failed', reason: error.message };
  }
  const cause = error instanceof Error ? errorFields(error.cause) : {};
  const reason = error instanceof Error && error.name === 'TimeoutError' ? 'runner request timed out'
    : error instanceof TypeError && error.message === 'fetch failed' ? 'fetch failed' : 'worker operation failed';
  return { ...fields, code: fields.code ?? cause.code ?? 'worker.failed', reason };
}

export async function main(): Promise<void> {
  const config = loadConfig('worker');
  const capacity = Number(process.env.RUNNER_CAPACITY ?? 1);
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 1000) throw new Error('invalid RUNNER_CAPACITY');
  const graceMs = drainGraceMs();
  const log = createLogger('worker', { runner_id: config.runnerId, group_id: config.groupId });
  const clients = workerClients(config, fetch, true);
  const verifier = new CapabilityVerifier({ coreUrl: config.coreUrl!, ...(config.corePublicUrl && { issuer: config.corePublicUrl }), runnerIds: [config.runnerId!] });
  const image = required(process.env.RUNNER_SANDBOX_IMAGE, 'RUNNER_SANDBOX_IMAGE');
  const redaction = await loadRedaction();
  const execute = claimExecutor(config, clients, verifier, image, { redaction });
  const worker = admissionLoop(capacity, clients.admit, (item, signal) => withStep(item.step_run_id, () =>
    inSpan('runner.step', async () => {
      let timings: Record<string, number> = {};
      const finished = await runClaim(item, {
        ...clients,
        onCapacityWait: worker.capacityWait,
        // The next step is ready now; this one keeps its slot until it closes.
        onReported: worker.wake,
        onTimings: (phases) => { timings = phases; },
        onSlotReleaseFailure: (error) => log.warn('scheduler slot release incomplete', workerFailure(error)),
        onSandboxTeardownFailure: (error) => log.error('sandbox teardown failed', workerFailure(error)),
        execute,
      }, signal);
      if (finished) log.info('runner step finished', timings);
      return finished;
    })), (error) => log.error('worker admission or teardown failed', workerFailure(error)));
  const server = createJsonServer({ log, decisionSupport: true,
    invocationSupport: !!config.corePublicUrl,
    functionCapabilities: async (signal) => {
      const [sandbox, vault] = await Promise.all([
        clients.request<Record<string, unknown>>('sandbox-ctl', '/internal/functions/capabilities', { method: 'GET', signal }),
        clients.request<{ json_body_auth: boolean }>('vault', '/internal/functions/capabilities', { method: 'GET', signal }),
      ]);
      return { ...sandbox, ...(config.corePublicUrl && { invocation_protocol_version: 1 }), ...(vault.json_body_auth && { json_body_auth: true }) };
    },
    inboundTokens: config.inboundTokens, routes: [{
    method: 'POST', path: '/internal/wake', callers: ['api'],
    async handle() {
      worker.wake();
      return { status: 204 };
    },
  }] });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listen.port, config.listen.host, resolve);
  });
  // Drain: stop claiming, let running steps finish for up to the grace
  // period, then hand what remains back to the queue with a logged reason.
  // The wake and health listener stays up until the drain ends.
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      const running = worker.running();
      if (running) log.info('runner draining', { running, grace_s: graceMs / 1000 });
      await worker.close({ graceMs, onGraceExpired: (remaining) =>
        log.warn('runner drain grace expired; releasing running steps', { running: remaining }) });
      server.close();
    })();
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
