import { silentPath, silentRequest } from './retention/silent.ts';
import { assistantLedger, recoverCalls } from './ledger/assistant.ts';
import { assistantRequest } from './resources/assistant.ts';
import { sweepConfig } from './resources/config-retention.ts';
import { syncAudit } from './ledger/audit-sync.ts';
import { noticeRouting, refreshNotices } from './ledger/notices.ts';
import { functionEnvironmentRoutes } from './resources/function-environments.ts';
import http from 'node:http';
import { CapabilityVerifier } from '@runbook/runner-shared/capability';
import { loadConfig, loadInstallId } from '@runbook/runner-shared/config';
import { openPool } from '@runbook/runner-shared/db';
import { createJsonHandler } from '@runbook/runner-shared/http';
import { createLogger, errorFields } from '@runbook/runner-shared/log';
import { AssertionVerifier } from './auth.ts';
import { seedRunners, syncDirectory, syncGroupProjects } from './directory-sync.ts';
import { heartbeatRunners, RunnerStates, startInstallationHeartbeat } from './installation-heartbeat.ts';
import { deliverBudgetAlerts } from './ledger/alerts.ts';
import { finalizePendingUsage } from './ledger/settle.ts';
import { stepCostRoute } from './ledger/step-cost.ts';
import { ledgerRoutes } from './ledger/routes.ts';
import { checkCoreContract } from './registration.ts';
import { sandboxMeterRoute } from './resources/activity.ts';
import { anthropicResources } from './resources/anthropic.ts';
import { installationImage, seedEnvironment } from './resources/environments.ts';
import { gatewayResources } from './resources/gateway.ts';
import { publicResources } from './resources/public.ts';
import { loadUsageMetrics } from './resources/usage.ts';
import { workerNotifier } from './scheduler/notify.ts';
import { coreWebhook } from './scheduler/webhook.ts';
import { scheduler } from './scheduler/service.ts';
import { retentionConfig } from './retention/config.ts';
import { runRetention } from './retention/job.ts';
import { archiveStore } from './retention/storage.ts';
import { createApiServer } from './server.ts';

export async function main(): Promise<void> {
  const retention = retentionConfig();
  const store = archiveStore(retention.location);
  const config = loadConfig('api');
  const installId = loadInstallId();
  const coreUrl = config.coreUrl!;
  const token = config.coreToken!;
  const orgId = config.orgId!;
  const directory = { coreUrl, installId, token, orgId };
  await checkCoreContract(coreUrl);
  const db = openPool('api', config.databaseUrl!);
  const archiveDb = retention.liveDays === null ? undefined : openPool('api', config.databaseUrl!, { max: 1 });
  const image = installationImage();
  if (image) await seedEnvironment(db, orgId, image);
  await seedRunners(db, config.runners ?? []);
  await syncGroupProjects(db, directory);
  const ledger = openPool('scheduler', config.schedulerDatabaseUrl!);
  // `loadConfig` checked the runner list (RUNNER_RUNNERS, or the single-runner variables).
  const runners = config.runners ?? [];
  const runnerStates = new RunnerStates();
  const log = createLogger('api');
  const verifier = new CapabilityVerifier({ coreUrl, ...(config.corePublicUrl && { issuer: config.corePublicUrl }), runnerIds: runners.map(({ id }) => id) });
  let alertDelivery: Promise<void> | undefined;
  const flushAlerts = () => {
    alertDelivery ??= deliverBudgetAlerts(ledger, { coreUrl, installId, token, log, noticeRouting: id => noticeRouting(db,id) })
      .catch(() => log.error('budget event delivery failed'))
      .finally(() => { alertDelivery = undefined; });
  };
  const schedule = scheduler({ db: ledger, coreUrl, installId, token, orgId, log, verifier,
    notify: workerNotifier(ledger, log), wakeAlerts: flushAlerts, requireDefaultEnvironment: true });
  const webhook = coreWebhook(ledger, { secret: config.coreWebhookSecret, orgId, wake: schedule.wake });
  const internal = createJsonHandler({
    log, inboundTokens: config.inboundTokens, workerTokens: config.workerTokens,
    callerRunners: config.anthropicRunnerId ? { anthropic: config.anthropicRunnerId, 'anthropic-sandbox': config.anthropicRunnerId } : {},
    routes: [
      ...schedule.routes,
      ...assistantLedger(ledger,orgId,flushAlerts),
      ...gatewayResources(db, verifier, orgId),
      ...functionEnvironmentRoutes(db, orgId, verifier),
      sandboxMeterRoute(ledger),
      ...ledgerRoutes(ledger, verifier, orgId, flushAlerts, true),
      stepCostRoute(ledger, verifier, flushAlerts),
      ...(config.anthropicRunnerId
        ? anthropicResources({ pool: db, ledger, verifier, orgId, states: runnerStates, wakeAlerts: flushAlerts }) : []),
    ],
  });
  const assertion = new AssertionVerifier({ db, coreUrl, installId, orgId });
  let previousSync = Promise.resolve();
  const sync = () => {
    previousSync = previousSync.then(async () => {
      const pending = await db.query('SELECT org_id,install_id,project_id,resource_type,resource_id,generation FROM config_sync WHERE delivered_at IS NULL ORDER BY queued_at LIMIT 100');
      await syncDirectory(db, directory);
      if (pending.rows.length) await db.query(`UPDATE config_sync s SET delivered_at=now()
        FROM jsonb_populate_recordset(NULL::config_sync,$1) p WHERE s.delivered_at IS NULL AND
        (s.org_id,s.install_id,s.project_id,s.resource_type,s.resource_id,s.generation)=
        (p.org_id,p.install_id,p.project_id,p.resource_type,p.resource_id,p.generation)`, [JSON.stringify(pending.rows)]);
    })
      .catch(() => log.error('directory sync failed'));
    return previousSync;
  };
  const resources = publicResources(db, config, sync, directory, { store, orgId, archiveDays: retention.archiveDays }, true);
  const server = createApiServer(assertion, request => {
    if (request.target === silentPath) return silentRequest(db, orgId, retention.liveDays, request);
    return request.target.startsWith('/runner/v1/assistant/') ? assistantRequest(ledger, config, request) : resources(request);
  },
    config.coreWebhookSecret ? webhook : undefined, async () =>
      (await schedule.metrics()) + (await loadUsageMetrics(db)), config.metricsToken);
  const internalServer = http.createServer((req, res) => {
    if (req.url === '/internal/webhooks/core') webhook(req, res);
    else internal(req, res);
  });
  function listen(listener: http.Server, address: ConfigAddress) {
    return new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(address.port, address.host, resolve);
    });
  }
  type ConfigAddress = typeof config.listen;
  await listen(internalServer, config.internalListen!);
  try {
    await listen(server, config.listen);
  } catch (error) {
    internalServer.close();
    throw error;
  }
  const sweep = () => { void schedule.sweep().catch(() => log.error('scheduler sweep failed')); };
  let archival: Promise<void> | undefined;
  const archive = () => {
    if (!archiveDb) return;
    archival ??= runRetention(archiveDb, store, orgId, retention)
      .then((steps) => { if (steps) log.info('runner detail archived', { count: steps }); })
      .catch((error) => log.error('runner retention failed', errorFields(error)))
      .finally(() => { archival = undefined; });
  };
  let finalizing: Promise<void> | undefined;
  const finalize = () => {
    finalizing ??= recoverCalls(ledger).then(() => finalizePendingUsage(ledger))
      .then((count) => { if (count) { log.info('provisional model charges finalized', { count }); flushAlerts(); } })
      .catch((error) => log.error('provisional charge finalization failed', errorFields(error)))
      .finally(() => { finalizing = undefined; });
  };
  let auditSync:Promise<void>|undefined;
  const timer = setInterval(() => {
    auditSync ??= syncAudit(db,coreUrl,installId,token)
      .catch(()=>log.error('audit synchronization failed'))
      .finally(()=>{auditSync=undefined;});
    archive();
    sweep();
    finalize();
    void refreshNotices(db, heartbeatRunners(runners).map(r => r.id))
      .then(flushAlerts).catch(() => log.error('runner notice check failed'));
    flushAlerts();
    void sweepConfig(db).catch(() => log.error('configuration cleanup failed'));
    void db.query("DELETE FROM assertion_replays WHERE expires_at < now() - interval '1 minute'")
      .catch(() => log.error('assertion replay cleanup failed'));
    void sync();
  }, 60_000).unref();
  sweep();
  archive();
  flushAlerts();
  void sync();
  const stopHeartbeat = heartbeatRunners(runners).length ? startInstallationHeartbeat({
    coreUrl, installId, token, runners, states: runnerStates, pool: ledger,
    functionDirectory: { pool: db, orgId },
    onLimit: (runner_id, code) => log.error('function capability limit exceeded', { runner_id, code,
      limit: { projects_100: '100 projects', bindings_100: '100 bindings per project', capability_256_kib: '256 KiB' }[code] }),
    onDegraded: (runner_id) => log.warn('runner probe incomplete, previous capabilities will age out', { runner_id }),
    gatewayUrl: config.decisionGatewayUrl, vaultUrl: config.urls.vault,
  }, () => log.error('runner installation heartbeat failed')) : undefined;
  const close = () => {
    clearInterval(timer);
    stopHeartbeat?.();
    function closeServer(listener: http.Server) {
      return new Promise<void>((resolve) => listener.close(() => resolve()));
    }
    void Promise.allSettled([closeServer(server), closeServer(internalServer), archival])
      .then(() => Promise.allSettled([db.end(), ledger.end(), archiveDb?.end()]));

  };
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
}
