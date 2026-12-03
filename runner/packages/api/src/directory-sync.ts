import type pg from 'pg';
import { loadCeiling, type AgentConfig } from './resources/agents.ts';
import { projectVaultDirectory } from './resources/anthropic-vault-selection.ts';
import type { RunnerEntry } from '@runbook/runner-shared/config';
import type { AgentDirectoryEntry } from '@runbook/runner-shared/contracts/core';

export async function syncAgent(options: { coreUrl: string; installId: string; token: string; fetch?: typeof fetch },
  entry: AgentDirectoryEntry) {
  const response = await (options.fetch ?? fetch)(
    `${options.coreUrl}/v1/runner-installs/${encodeURIComponent(options.installId)}/agents/${encodeURIComponent(entry.agent_id)}`, {
      method: 'PUT', headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(entry), redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
  if (!response.ok) throw new Error('runner agent directory sync failed');
}

type DirectoryOptions = Parameters<typeof syncAgent>[0] & { orgId: string };

/**
 * Seeds the runners `RUNNER_RUNNERS` lists, and their groups with the
 * runner's kind, so the scheduler can admit work for a runner that joined
 * after install (the Anthropic runner). The core's group registry stays
 * authoritative for a group's projects and kind; a runner's capacity follows
 * the configuration. Entries without a group (the single-runner variables)
 * are left to the installer.
 */
export async function seedRunners(pool: pg.Pool, runners: readonly RunnerEntry[]): Promise<void> {
  const seeded = runners.filter(({ group_id }) => group_id);
  if (!seeded.length) return;
  const rows = JSON.stringify(seeded.map(({ id, group_id, kind, capacity }) => ({ id, group_id, kind, capacity })));
  await pool.query(
    `INSERT INTO groups(group_id, name, kind)
     SELECT DISTINCT ON (group_id) group_id, group_id, kind FROM jsonb_to_recordset($1::jsonb) AS r(group_id text, kind text)
     ON CONFLICT (group_id) DO NOTHING`, [rows]);
  await pool.query(
    `INSERT INTO runners(runner_id, group_id, name, capacity)
     SELECT id, group_id, kind, capacity FROM jsonb_to_recordset($1::jsonb) AS r(id text, group_id text, kind text, capacity int)
     ON CONFLICT (runner_id) DO UPDATE SET capacity = EXCLUDED.capacity WHERE runners.group_id = EXCLUDED.group_id`, [rows]);
}

export async function syncGroupProjects(pool: pg.Pool, options: DirectoryOptions): Promise<void> {
  const response = await (options.fetch ?? fetch)(
    `${options.coreUrl}/v1/runner-installs/${encodeURIComponent(options.installId)}/groups`, {
      headers: { authorization: `Bearer ${options.token}` },
      redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
  if (!response.ok) throw new Error('runner group registry unavailable');
  const status = await response.json() as {
    install_id?: string; groups?: { id: string; projects: string[]; kind?: unknown; all_projects?: unknown }[];
  } | null;
  if (status?.install_id !== options.installId || !Array.isArray(status.groups) ||
      status.groups.some((group) => !group || typeof group.id !== 'string' || !Array.isArray(group.projects) ||
        group.projects.some((project) => typeof project !== 'string') ||
        (group.all_projects !== undefined && typeof group.all_projects !== 'boolean') ||
        (group.kind !== undefined && group.kind !== 'native' && group.kind !== 'anthropic')) ||
      new Set(status.groups.map(({ id }) => id)).size !== status.groups.length) {
    throw new Error('invalid runner group registry');
  }
  await pool.query(
    `UPDATE groups g SET projects = snapshot.projects, all_projects = snapshot.all_projects, updated_at = now()
     FROM (
       SELECT local.group_id, COALESCE(remote.projects, '[]'::jsonb) AS projects,
         COALESCE(remote.all_projects, false) AS all_projects
       FROM groups local LEFT JOIN jsonb_to_recordset($1::jsonb) AS remote(id text, projects jsonb, all_projects boolean)
         ON remote.id = local.group_id
     ) snapshot
     WHERE g.group_id = snapshot.group_id
       AND (g.projects IS DISTINCT FROM snapshot.projects OR g.all_projects IS DISTINCT FROM snapshot.all_projects)`,
    [JSON.stringify(status.groups)],
  );
  // A group's kind is fixed when its runner joins the core (older cores don't send it).
  await pool.query(
    `UPDATE groups g SET kind = remote.kind, updated_at = now()
     FROM jsonb_to_recordset($1::jsonb) AS remote(id text, kind text)
     WHERE remote.id = g.group_id AND remote.kind IS NOT NULL AND g.kind IS DISTINCT FROM remote.kind`,
    [JSON.stringify(status.groups)],
  );
}

export async function syncDirectory(pool: pg.Pool, options: DirectoryOptions): Promise<void> {
  await syncGroupProjects(pool, options);
  const { rows } = await pool.query<Omit<AgentDirectoryEntry, 'ceiling'> & { config: AgentConfig; kind: string }>(
    `SELECT a.id AS agent_id, a.name, a.project_id, a.group_id, a.status, v.id AS version_id, v.config, g.kind
     FROM agents a JOIN agent_versions v ON v.id = a.current_version_id
     JOIN groups g ON g.group_id = a.group_id AND (g.all_projects OR g.projects ? a.project_id)
     WHERE a.status <> 'draft'
     ORDER BY a.id`,
  );
  // Each project's Anthropic vaults, read once per pass: the same list goes with each of its Anthropic agents.
  const vaults = new Map<string, ReturnType<typeof projectVaultDirectory>>();
  const results = await Promise.allSettled(rows.map(async ({ config, kind, ...entry }) => {
    const ceiling = await loadCeiling(pool, config, entry.project_id, options.orgId, true);
    // The core routes and checks by runner kind; absent means native.
    if (kind === 'anthropic') {
      ceiling.runner_kind = 'anthropic';
      // The core checks a runbook's `vaults:` against these at publish (design §6.6).
      if (!vaults.has(entry.project_id)) vaults.set(entry.project_id, projectVaultDirectory(pool, entry.project_id));
      ceiling.anthropic_vaults = await vaults.get(entry.project_id)!;
    }
    await syncAgent(options, { ...entry, ceiling });
  }));
  if (results.some(({ status }) => status === 'rejected')) throw new Error('runner agent directory sync failed');
}
