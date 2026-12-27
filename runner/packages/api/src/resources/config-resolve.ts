import type pg from 'pg';
import type { Config } from '@runbook/runner-shared/config';
import { findSecretShapedValues } from '@runbook/runner-shared/secret-shape';
import type { PublicRequest } from '../server.ts';
import { agentResources, type SkillDirectory, type WriteReview } from './agent-routes.ts';
import type { AgentConfig } from './agents.ts';
import { catalogResources, catalogs } from './catalog.ts';
import { digest, fail, object, type Target } from './config-plan.ts';
import { semantic, type Table } from './config-state.ts';

type Fields = Record<string, unknown>;
export function requiresReview(t: Target, input: Fields) {
  if (t.kind === 'agents' && input.status === 'archived') fail(403, 'auth.browser_session_required');
  if (t.kind === 'agents' && Array.isArray(input.credentials)) {
    for (const ref of input.credentials) {
      if (Object.keys(object(ref)).some((key) => !['credential_id', 'delivery', 'env_value'].includes(key))) fail();
    }
  }
  if (t.kind === 'groups' && 'projects' in input) fail();
  if (t.action === 'pin') return 'manual_tools' in input;
  if (t.action === 'create') return true;
  switch (t.kind) {
    case 'agents':
      return t.action !== 'pause';
    case 'groups':
      return ['name', 'sandbox', 'compute_rate'].some((k) => k in input);
    case 'providers':
      return true;
    case 'profiles':
      return Object.keys(input).some((k) => !['model', 'sharing', 'options'].includes(k));
    case 'mcp-servers':
      return Object.keys(input).some((k) => !['snapshot_id', 'never_allowed', 'tool_labels', 'sharing'].includes(k));
    case 'policy':
      return 'anthropic_web_tools' in input || 'anthropic_cloud_unrestricted_network' in input;
  }
}

// Invoke the human handler in read-only mode first. The locked pass consumes
// the exact skill pins fetched outside the transaction. Only apply can write.
export function resolver(
  pool: pg.Pool,
  config: Config,
  directory: SkillDirectory | undefined,
  req: PublicRequest,
  t: Target,
  proposal: string,
) {
  const agents = agentResources(pool, async () => {}, directory);
  const catalog = catalogResources(pool, config, async () => {});
  return async (db: pg.PoolClient, stage: WriteReview['stage'], resolved?: Fields) => {
    const review: WriteReview = {
      stage,
      id: proposal.slice(4),
      pins: (resolved?.config as AgentConfig | undefined)?.skill_pins,
      check: (value) => {
        if (digest(value) !== digest(resolved)) fail(409, 'runner.proposal_stale');
      },
    };
    const id = t.action === 'create' ? undefined : t.id;
    const result =
      t.kind === 'agents'
        ? await agents(req, t.project, id, undefined, db, review)
        : await catalog(req, t.kind, id, t.action === 'pin' ? 'pin' : undefined, db, review);
    return object(result.body);
  };
}

export async function resolvedPlan(
  db: pg.PoolClient,
  org: string,
  t: Target,
  row: Fields,
  input: Fields,
  resolve: ReturnType<typeof resolver>,
  preflight: Fields,
) {
  const dependencies: Fields = {};
  const names: Fields = {};
  const references: Record<string, string> = {};
  async function rows(table: Table, ids: unknown[], extra = '') {
    const selected = ids.filter((v): v is string => typeof v === 'string');
    if (!selected.length) return [];
    const key = table === 'groups' ? 'group_id' : 'id';
    const lock = ['agent_versions', 'mcp_tool_snapshots', 'environment_versions'].includes(table) ? '' : 'FOR SHARE';
    const { rows } = await db.query(
      `SELECT ${semantic(table)} FROM ${table} WHERE ${key}=ANY($1::text[]) ${extra} ORDER BY ${key} ${lock}`,
      extra.includes('$2') ? [selected, org] : [selected],
    );
    if (rows.length !== new Set(selected).size) fail(409, 'runner.resource_changed');
    for (const item of rows) if (item.name) references[item[key]] = item.name;
    dependencies[table] = digest(rows);
    return rows;
  }
  const create = t.action === 'create';
  if (create || 'name' in input) {
    const table = t.kind === 'agents' ? { table: 'agents', id: 'id' } : catalogs[t.kind];
    if (t.kind !== 'policy') {
      const clash = await db.query(
        `SELECT 1 FROM ${table.table} WHERE
        (${table.id}=$1 AND $3 OR (${table.id}<>$1 AND name=$2
        ${t.project ? 'AND project_id=$4' : ''} ${t.kind === 'mcp-servers' ? 'AND deleted_at IS NULL' : ''}))`,
        [t.id, input.name, create, ...(t.project ? [t.project] : [])],
      );
      if (clash.rowCount) fail(409, 'runner.name_conflict');
    }
  }
  let before: Fields = { ...row };
  const a = preflight.config as AgentConfig | undefined;
  if (t.kind === 'agents') {
    const [v] = await rows('agent_versions', [row.current_version_id]);
    if (v) before = { ...row, config: v.config, ceiling: v.ceiling };
    // Display removed references too. Missing retired items must not prevent removal.
    const prior = v?.config as AgentConfig | undefined;
    for (const [table, key, ids] of [
      ['groups', 'group_id', [row.group_id]],
      ['profiles', 'id', prior?.profiles ?? []],
      ['mcp_servers', 'id', prior?.mcp?.map((m) => m.server_id) ?? []],
      ['credentials', 'id', prior?.credentials?.map((c) => c.credential_id) ?? []],
      ['environments', 'id', [prior?.environment_id]],
    ] as const) {
      const keys = ids.filter(Boolean);
      if (!keys.length) continue;
      const scoped = table === 'credentials' || table === 'environments';
      const result = await db.query(
        `SELECT ${key},name FROM ${table} WHERE ${key}=ANY($1::text[]) ${scoped ? 'AND org_id=$2' : ''} ORDER BY ${key} FOR SHARE`,
        scoped ? [keys, org] : [keys],
      );
      for (const item of result.rows) references[item[key]] = item.name;
    }
    await rows('groups', [preflight.group_id]);
    await rows('environments', [a?.environment_id], 'AND org_id=$2 AND deleted_at IS NULL');
    await rows('environment_versions', [a?.environment_version_id]);
  }
  const profiles = await rows('profiles', a?.profiles ?? []);
  const providers = await rows('providers', [
    ...profiles.map((p) => p.provider_id),
    input.provider_id ?? row.provider_id,
  ]);
  const servers = await rows('mcp_servers', a?.mcp?.map((m) => m.server_id) ?? [], 'AND deleted_at IS NULL');
  const tools = await rows('mcp_tool_snapshots', [...servers.map((s) => s.pinned_snapshot_id), row.pinned_snapshot_id]);
  const creds = await rows(
    'credentials',
    [
      ...providers.map((p) => p.credential_id),
      ...servers.map((s) => s.credential_id),
      ...(a?.credentials.map((c) => c.credential_id) ?? []),
      input.credential_id,
      row.credential_id,
    ],
    "AND org_id=$2 AND deleted_at IS NULL AND status<>'revoked'",
  );
  for (const c of creds) names[c.id] = c.name;
  const resolved = await resolve(db, 'locked', preflight);
  if (digest(resolved) !== digest(preflight)) fail(409, 'runner.resource_changed');
  const change: Fields = { ...resolved };
  if (creds.length) change.credential_names = names;
  if (a?.mcp?.length)
    change.tool_snapshots = tools.map((s) => ({
      id: s.id,
      server_id: s.server_id,
      tools: s.tools.filter((tool: Fields) => a.mcp?.some((m) => m.server_id === s.server_id && m.tool === tool.name)),
    }));
  if (t.kind === 'providers' && (input.type ?? row.type) === 'anthropic-api') change.model_delivery = true;
  const fields = Object.keys(change).sort();
  const prior: Fields = create ? {} : Object.fromEntries(fields.map((k) => [k, before[k] ?? null]));
  if (row.name || change.name) change.target_name = change.name ?? row.name;
  if (Object.keys(references).length) change.reference_names = references;
  if (findSecretShapedValues([prior, change]).length) fail(403, 'auth.browser_session_required');
  const classification = 'proposal_only' as const;
  const diff = {
    fields: Object.keys(input).sort(),
    classification,
    reasons: [classification],
    dependency_digest: digest(dependencies),
  };
  return { classification, diff, prior, change, dependencies, apply: () => resolve(db, 'apply', resolved) };
}
