import type pg from 'pg';
import { validateEgress, type AgentConfig } from './agents.ts';

/** Something a save accepted that the gateway will still block at run time. */
export interface SaveWarning { code: 'egress.host_not_allowed' | 'egress.host_read_only'; host: string; message: string }

/**
 * Hosts the organization's Default egress doesn't cover. The save stands: an
 * admin may allow the host next. It names only hosts the caller sent, never
 * the rest of the organization's list.
 */
async function hostWarnings(db: pg.Pool, hosts: { host: string; label?: string }[]): Promise<SaveWarning[]> {
  if (!hosts.length) return [];
  const { rows: [policy] } = await db.query<{ default_egress: AgentConfig['egress'] }>('SELECT default_egress FROM policy');
  if (!policy) return [];
  const allowed = new Map(validateEgress(policy.default_egress).map(({ host, label }) => [host, label]));
  const fix = 'An organization admin can change Default egress on the runner Policy page.';
  return hosts.flatMap(({ host, label }): SaveWarning[] => {
    const rule = allowed.get(host);
    if (!rule) return [{ code: 'egress.host_not_allowed', host, message: `The organization doesn't allow ${host}, so requests to it are blocked. ${fix}` }];
    if (label === 'write' && rule === 'read') {
      return [{ code: 'egress.host_read_only', host, message: `The organization allows only reads from ${host}, so writes to it are blocked. ${fix}` }];
    }
    return [];
  });
}

/** A saved change is never reported as failed because its warnings couldn't be read. */
const reply = async (warnings: Promise<SaveWarning[]>): Promise<{ warnings?: SaveWarning[] }> => {
  const found = await warnings.catch(() => []);
  return found.length ? { warnings: found } : {};
};

/** An agent whose sandbox traffic goes through the gateway: Anthropic's cloud sandbox has its own network rules. */
export const agentWarnings = (db: pg.Pool, group: string, config: Partial<AgentConfig> | null | undefined) => reply((async () => {
  if (!config?.egress?.length) return [];
  const { rowCount } = await db.query(
    `SELECT 1 FROM groups WHERE group_id = $1 AND (kind = 'native' OR EXISTS (
       SELECT 1 FROM environment_versions WHERE id = $2 AND config->>'sandbox' = 'self_hosted'))`,
    [group, config.environment_version_id ?? null]);
  return rowCount ? hostWarnings(db, validateEgress(config.egress)) : [];
})());

/** A connection sandboxes use through the gateway's proxy. */
export const connectionWarnings = (db: pg.Pool, org: string, id: string) => reply((async () => {
  const { rows: [row] } = await db.query<{ hosts: unknown }>(
    `SELECT binding->'hosts' AS hosts FROM credentials WHERE id = $1 AND org_id = $2 AND delivery ? 'proxy' AND status <> 'revoked'`, [id, org]);
  return Array.isArray(row?.hosts) ? hostWarnings(db, row.hosts.map((host) => ({ host: String(host).toLowerCase() }))) : [];
})());
