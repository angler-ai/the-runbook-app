import type pg from 'pg';
import type { Config } from '@runbook/runner-shared/config';
import { canonicalJson } from '@runbook/runner-shared/binding';
import { matchPublicRoute, type ConfigProposalAccepted } from '@runbook/runner-shared/contracts/public';
import { findSecretShapedValues } from '@runbook/runner-shared/secret-shape';
import { catalogs, hash, isCatalog, mcpSource, validateCatalog, validateToolAccess } from './catalog.ts';
import { semantic } from './config-state.ts';

type Fields = Record<string, unknown>;
type Classification = ConfigProposalAccepted['classification'];
export type Target = { kind: keyof typeof catalogs | 'agents'; project: string; id: string; action?: string };
import { checkInput, fail, object, digest } from '@runbook/runner-shared/config-review';
export { checkInput, fail, object, digest, etag } from '@runbook/runner-shared/config-review';
export function targetOf(method: string, path: string): Target | undefined {
  if (
    !path
      .split('/')
      .slice(1)
      .every((x) => /^[\w.:-]{1,128}$/.test(x) && x !== '.' && x !== '..')
  )
    return;
  const route = matchPublicRoute(method, path);
  if (!route || (method !== 'GET' && !route.config_review)) return;
  const [, , , kind, id, child, agent, action] = path.split('/');
  if (method === 'POST' && kind === 'projects' && id && child === 'agents' && !agent)
    return { kind: 'agents', project: id, id: '', action: 'create' };
  if (method === 'POST' && isCatalog(kind) && !id) return { kind, project: '', id: '', action: 'create' };
  if (kind === 'projects' && id && child === 'agents' && agent && (!action || action === 'pause'))
    return { kind: 'agents', project: id, id: agent, action };
  if (isCatalog(kind) && (id || kind === 'policy') && (!child || child === 'pin'))
    return { kind, project: '', id: id ?? '1', action: child };
}

export async function state(db: pg.Pool | pg.PoolClient, t: Target, lock: boolean) {
  if (t.action === 'create') return {} as Fields;
  const spec = t.kind === 'agents' ? { table: 'agents' as const, id: 'id' } : catalogs[t.kind];
  const row = await db.query<Fields>(
    `SELECT ${semantic(spec.table)} FROM ${spec.table}
    WHERE ${spec.id}=$1 ${t.project ? 'AND project_id=$2' : ''}
    ${t.kind === 'mcp-servers' ? 'AND deleted_at IS NULL' : ''} ${lock ? 'FOR UPDATE' : ''}`,
    t.project ? [t.id, t.project] : [t.id],
  );
  return row.rows[0];
}

function only(change: Fields, fields: string[]) {
  if (!Object.keys(change).length) fail();
  if (Object.keys(change).some((k) => !fields.includes(k))) fail(403, 'auth.browser_session_required');
}

async function pin(db: pg.PoolClient, row: Fields, change: Fields) {
  only(change, ['snapshot_id', 'tool_labels', 'never_allowed']);
  validateToolAccess(change);
  const id = change.snapshot_id;
  if (typeof id !== 'string' || !id) fail();
  // Snapshot rows are immutable. Only the server pointer is writable by the API.
  const snapshots = await db.query<{ id: string; tools: Fields[] }>(
    `SELECT id,tools FROM mcp_tool_snapshots WHERE server_id=$1 AND source_hash=$2
      AND NOT manual AND id IN ($3,$4)`,
    [row.id, hash(mcpSource(row)), id, row.pinned_snapshot_id],
  );
  const next = snapshots.rows.find((s) => s.id === id);
  const old = snapshots.rows.find((s) => s.id === row.pinned_snapshot_id);
  if (!next) fail(409, 'catalog.invalid_snapshot');
  const subset =
    old && next.tools.every((tool) => old.tools.some((before) => canonicalJson(before) === canonicalJson(tool)));
  delete change.snapshot_id;
  change.pinned_snapshot_id = id;
  return { subset, tools: digest(next.tools), previous: old?.tools ?? [], selected: next.tools };
}

export async function plan(db: pg.PoolClient, config: Config, org: string, t: Target, row: Fields, input: unknown) {
  const change = { ...object(input ?? {}) };
  checkInput(change);
  let classification: Classification = 'narrowing';
  const dependencies: Fields = {};
  const before = { ...row };
  const reviewed: Fields = row.name ? { target_name: row.name } : {};
  let credential = row.credential_id;
  if (t.kind === 'agents') {
    if (t.action !== 'pause' || !['active', 'paused'].includes(String(row.status)) || Object.keys(change).length)
      fail();
    change.status = 'paused';
  } else {
    if (t.kind === 'groups' || t.kind === 'policy') {
      only(
        change,
        t.kind === 'groups'
          ? ['concurrency', 'cost_per_day_usd', 'cost_per_month_usd', 'alert_threshold_percent', 'function_limits']
          : [
              'org_concurrency',
              'agent_concurrency',
              'org_cost_per_day_usd',
              'org_cost_per_month_usd',
              'default_egress',
              'project_limits',
              'time_zone',
              'agent_max_cost_usd',
              'run_max_cost_usd',
              'alert_threshold_percent',
              'function_limits',
              'credential_max_age_days',
            ],
      );
      for (const [key, value] of Object.entries(change)) {
        const before = row[key];
        if (
          !key.endsWith('concurrency') ||
          typeof value !== 'number' ||
          typeof before !== 'number' ||
          value <= 0 ||
          before <= 0
        )
          classification = 'proposal_only';
        else if (value > before && classification !== 'proposal_only') classification = 'widening';
      }
    } else if (t.kind === 'mcp-servers') {
      if (row.storage !== 'runbook') classification = 'proposal_only';
      if (t.action === 'pin') {
        const result = await pin(db, row, change);
        dependencies.tools = result.tools;
        before.tools = result.previous;
        reviewed.tools = result.selected;
        if (!result.subset && classification !== 'proposal_only') classification = 'widening';
      } else only(change, ['tool_labels', 'never_allowed', 'sharing']);
      validateToolAccess(change);
      const denied = change.never_allowed ?? row.never_allowed;
      if (
        classification !== 'proposal_only' &&
        ('sharing' in change ||
          ('tool_labels' in change && canonicalJson(change.tool_labels) !== canonicalJson(row.tool_labels)) ||
          !(row.never_allowed as string[]).every((n) => (denied as string[]).includes(n)))
      )
        classification = 'widening';
    } else {
      only(change, t.kind === 'profiles' ? ['model', 'sharing', 'options'] : ['sharing']);
      if ('options' in change) only(object(change.options), ['max_response_bytes', 'max_output_tokens', 'effort']);
      if (t.kind === 'providers' && (row.auth !== 'stored' || row.type === 'anthropic-api'))
        fail(403, 'auth.browser_session_required');
      classification = 'widening';
      if (t.kind === 'profiles') {
        const provider = await db.query(`SELECT ${semantic('providers')} FROM providers WHERE id=$1 FOR SHARE`, [
          row.provider_id,
        ]);
        if (!provider.rows[0]) fail();
        dependencies.provider = digest(provider.rows[0]);
        credential = provider.rows[0].credential_id;
      }
    }
    if (credential) {
      const cred = await db.query(
        `SELECT ${semantic('credentials')} FROM credentials WHERE id=$1 AND org_id=$2 AND deleted_at IS NULL AND status<>'revoked' FOR SHARE`,
        [credential, org],
      );
      if (!cred.rows[0]) fail(409, 'runner.resource_changed');
      dependencies.binding = digest(cred.rows[0]);
    }
    await validateCatalog(db, t.kind, change, row, org, config);
  }
  if (findSecretShapedValues(change).length) fail();
  const fields = Object.keys(change).sort();
  const privateView = (source: Fields) => Object.fromEntries(fields.map((k) => [k, source[k] ?? null]));
  const prior: Fields = privateView(before);
  if (reviewed.tools) prior.tools = before.tools;
  if (findSecretShapedValues(reviewed).length) fail(403, 'auth.browser_session_required');
  if (findSecretShapedValues(prior).length) fail(403, 'auth.browser_session_required');
  const publicFields = fields.filter((k) => !['description', 'instructions', 'default_egress'].includes(k));
  const view = (source: Fields) => Object.fromEntries(publicFields.map((k) => [k, source[k] ?? null]));
  const diff = {
    fields,
    before: view(before),
    after: view(change),
    classification,
    reasons: [classification],
    dependency_digest: digest(dependencies),
  };
  const apply = async () => {
    const table = t.kind === 'agents' ? { table: 'agents', id: 'id' } : catalogs[t.kind];
    // Column names have passed the closed per-operation lists above.
    const keys = fields;
    if (keys.length) {
      const args = keys.map((k) =>
        typeof change[k] === 'object' && change[k] !== null ? JSON.stringify(change[k]) : change[k],
      );
      await db.query(
        `UPDATE ${table.table} SET ${keys.map((k, i) => k + '=$' + (i + 2)).join(',')},updated_at=now()
        WHERE ${table.id}=$1`,
        [t.id, ...args],
      );
    }
    return t.action === 'pause' ? undefined : { id: t.id, ...view(change) };
  };
  return { classification, dependencies, change: { ...change, ...reviewed }, prior, diff, apply };
}
