// Retention of Managed Agents sessions (design §6.5), role
// `anthropic-retention` (a daily CronJob). Session history stays at Anthropic
// until deleted; once a session ended longer ago than the transcript
// retention, it is deleted there, but only after runner-api confirms our own
// transcript copy (live or archived) exists. A session without our copy is
// kept and logged. Each deletion is audited and marked on the row, so the
// next run doesn't list it again. A step run retried or claimed again has one
// session (row) per claim; each is deleted on its own.
import Anthropic from '@anthropic-ai/sdk';
import { anthropicApi } from './runner-api.ts';
import { platformPolicy, refuseCustomHeaders } from './deployment.ts';
import { providerPlatforms } from './provider-keys.ts';
import type { PlatformResolver } from './session.ts';
import type { AnthropicApi, ExpiredSession } from './types.ts';
import { workerClients } from '@runbook/runner-shared/agent/clients';
import { loadConfig } from '@runbook/runner-shared/config';
import { createLogger, errorFields } from '@runbook/runner-shared/log';

const log = createLogger('anthropic', { component: 'retention' });
const DAY_MS = 86_400_000;
/** Bounds one run: 1000 pages of up to 500 rows. */
const MAX_PAGES = 1_000;

export interface RetentionDeps {
  api: Pick<AnthropicApi, 'expiredSessions' | 'markDeleted' | 'audit'>;
  platform: PlatformResolver;
}

/** A 404 from Anthropic: the session is already gone there. */
const gone = (error: unknown) => error instanceof Anthropic.APIError && error.status === 404;

export async function runRetention(deps: RetentionDeps, retentionDays: number): Promise<{ deleted: number; kept: number }> {
  let deleted = 0;
  const kept = new Set<string>();
  const platforms = new Map<string, ReturnType<PlatformResolver>>();
  const platform = (providerId: string) => {
    let found = platforms.get(providerId);
    if (!found) {
      found = deps.platform({ id: providerId });
      platforms.set(providerId, found);
    }
    return found;
  };
  // A cursor walks the whole list: rows that stay (kept, or failing for now) never hide the ones after them.
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows: ExpiredSession[] = await deps.api.expiredSessions(retentionDays * DAY_MS, after);
    for (const row of rows) {
      if (!row.transcript_copy) {
        if (!kept.has(row.session_id)) {
          kept.add(row.session_id);
          log.warn('session kept at Anthropic: no transcript copy', { step_run_id: row.step_run_id, session_id: row.session_id });
        }
        continue;
      }
      try {
        const client = (await platform(row.provider_id)).client();
        try {
          await client.beta.sessions.delete(row.session_id, {}, { signal: AbortSignal.timeout(30_000) });
        } catch (error) {
          if (!gone(error)) throw error;
        }
        await deps.api.audit({ action: 'anthropic.session_deleted', resource_type: 'step_run', resource_id: row.step_run_id,
          detail: { session_id: row.session_id, provider_id: row.provider_id, retention_days: retentionDays } });
        await deps.api.markDeleted(row.step_run_id, row.claim_id);
        deleted++;
      } catch (error) {
        log.warn('session deletion failed', { step_run_id: row.step_run_id, session_id: row.session_id, ...errorFields(error) });
      }
    }
    if (!rows.length) break;
    after = rows.at(-1)!.session_id;
  }
  log.info('session retention finished', { deleted, kept: kept.size, retention_days: retentionDays });
  return { deleted, kept: kept.size };
}

/** `RUNNER_RETENTION_LIVE_DAYS`, as runner-api reads it: whole days 1 to 36500, or `off`. */
function retentionDays(value = process.env.RUNNER_RETENTION_LIVE_DAYS ?? '30'): number | null {
  if (value === 'off') return null;
  if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 36_500) {
    throw new Error('RUNNER_RETENTION_LIVE_DAYS must be a whole number of days from 1 to 36500, or off');
  }
  return Number(value);
}

/** Role `anthropic-retention`: the coordinator's identity and configuration, one pass, then exit. */
export async function main(): Promise<void> {
  refuseCustomHeaders('anthropic-retention');
  const days = retentionDays();
  if (days === null) {
    log.info('session retention is off');
    return;
  }
  const config = loadConfig('anthropic', { ...process.env, RUNNER_ROLE: 'anthropic' });
  const { request } = workerClients(config);
  await runRetention({ api: anthropicApi(request), platform: providerPlatforms(request, { policy: platformPolicy() }) }, days);
}
