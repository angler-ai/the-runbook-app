// Runner policy for a release (design §7.5, rule 1), read by the vault from
// runner-api's configuration before it asks the core for anything: the
// credential is shared with the step's project, listed in the agent version
// pinned at claim with that delivery mode, allowed in the step's runner
// group (an "all groups" credential not in an Anthropic group), supported by
// its type, and not revoked, and the agent is active. An environment key and
// a Claude API provider's key are never released for a step: the Anthropic
// sandbox worker and coordinator read them through their own routes.
// (The group check is then enforced cryptographically by the binding at
// unwrap.)
import type pg from 'pg';
import type { Delivery, GrantClaims } from '@runbook/runner-shared/contracts/core';
import { allowsLabel, gatewayClaim } from '@runbook/runner-shared/gateway-claim';
import { bindingHash } from '@runbook/runner-shared/binding';
import { credentialBinding } from './types/index.ts';
import { GOOGLE_IDENTITY } from './types/google-identity.ts';
import { VaultError } from './errors.ts';
import type { CredentialRow } from './secrets.ts';
import { canonicalGroups, groupAllowed, typeImpl } from './types/index.ts';

export const notAllowed = () =>
  new VaultError(403, 'release.not_allowed', 'the agent version may not use this credential this way');

/** Sharing defaults to none: a project sees only what is shared with it. */
export function sharedWith(sharing: unknown, projectId: string): boolean {
  const projects = (sharing as { projects?: unknown } | null)?.projects;
  if (projects === 'all') return true;
  return Array.isArray(projects) && projects.includes(projectId);
}

/** Shared with no project: `none`, or an empty list. */
export function sharedWithNoProject(sharing: unknown): boolean {
  const projects = (sharing as { projects?: unknown } | null)?.projects;
  return projects !== 'all' && !(Array.isArray(projects) && projects.length > 0);
}

interface AgentVersionRow {
  agent_id: string;
  project_id: string;
  group_id: string;
  status: string;
  config: { profiles?: string[]; credentials?: { credential_id?: unknown; delivery?: unknown }[] };
}

type PolicyClaims = Parameters<typeof gatewayClaim>[0] &
  Pick<GrantClaims, 'agent_id' | 'agent_version' | 'connections' | 'destructive' | 'model_profile'>;

export async function checkRunnerPolicy(
  pool: pg.Pool | pg.PoolClient,
  capability: PolicyClaims,
  credential: CredentialRow,
  delivery: Delivery,
): Promise<void> {
  // Design §6.6: Anthropic holds the only copy of an `anthropic_vault` credential; nothing is released to a step.
  if (credential.storage === 'anthropic_vault') {
    throw new VaultError(403, 'release.anthropic_vault', 'the credential is stored in an Anthropic vault');
  }
  const context = gatewayClaim(capability);
  if (!allowsLabel(credential.label, capability.destructive, context.readOnly) ||
      (capability.reach === 'read' && !capability.connections?.includes(credential.id)) ||
      (!context.function && delivery !== 'model' && capability.connections !== null && !capability.connections.includes(credential.id))) throw notAllowed();
  if (delivery === 'token') {
    throw new VaultError(403, 'release.token_delivery_disabled', 'token delivery is unavailable until the vault supports it');
  }
  if (context.function || credential.type === GOOGLE_IDENTITY) {
    const { rows: [group] } = await pool.query<{ kind: string }>(
      `SELECT kind FROM groups WHERE group_id = $1 AND (all_projects OR projects ? $2)`,
      [capability.group_id, capability.project_id]);
    if (group?.kind !== 'native' || credential.status !== 'active') throw notAllowed();
    const binding = credentialBinding(credential.type, credential.config, canonicalGroups(credential.groups));
    if (credential.type === GOOGLE_IDENTITY && delivery !== (binding.url ? 'mcp' : 'proxy')) throw notAllowed();
    if (context.function) {
      const fingerprint = bindingHash(credential.type, binding).toString('hex');
      if (delivery !== 'proxy' || !binding.request_policy ||
          !Object.values(context.function.execution.connections).some((pin) =>
            pin.connection_id === credential.id && pin.privilege === credential.label && pin.fingerprint === fingerprint)) throw notAllowed();
    }
  }
  if (!context.function) await checkAgentPolicy(pool, capability, credential, delivery);
  if (credential.status === 'revoked') throw new VaultError(403, 'release.not_allowed', 'the credential is revoked');
  const { rowCount: anthropicKey } = await pool.query(
    `SELECT 1 FROM environment_versions WHERE config->>'environment_key_credential_id' = $1
     UNION ALL SELECT 1 FROM providers WHERE type = 'anthropic-api' AND credential_id = $1 LIMIT 1`, [credential.id]);
  if (anthropicKey || !sharedWith(credential.sharing, capability.project_id) ||
      !typeImpl(credential.type).deliveries.includes(delivery)) throw notAllowed();
  let groups;
  try { groups = canonicalGroups(credential.groups); } catch { throw notAllowed(); }
  if (!groupAllowed(groups, capability.group_id)) throw notAllowed();
  if (groups === 'all' && !context.function && credential.type !== GOOGLE_IDENTITY) {
    const { rows: [group] } = await pool.query<{ kind: string }>('SELECT kind FROM groups WHERE group_id = $1',
      [capability.group_id]);
    if (group?.kind === 'anthropic') throw notAllowed();
  }
}

async function checkAgentPolicy(pool: pg.Pool | pg.PoolClient, capability: PolicyClaims, credential: CredentialRow, delivery: Delivery) {
  const { rows } = await pool.query<AgentVersionRow>(
    `SELECT v.agent_id, a.project_id, a.group_id, a.status, v.config
     FROM agent_versions v JOIN agents a ON a.id = v.agent_id
     WHERE v.id = $1 AND v.agent_id = $2`,
    [capability.agent_version, capability.agent_id],
  );
  const version = rows[0];
  if (!version) throw notAllowed();
  if (version.project_id !== capability.project_id || version.group_id !== capability.group_id) throw notAllowed();
  // Only an active agent gets credentials: draft, paused and archived are refused.
  if (version.status !== 'active') throw notAllowed();
  if (delivery === 'model') {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM profiles p JOIN providers v ON v.id = p.provider_id
       WHERE v.credential_id = $1 AND p.id = ANY($2::text[])
         AND ($3::text IS NULL OR p.name = $3)
         AND (p.sharing->>'projects' = 'all' OR p.sharing->'projects' ? $4)
         AND (v.sharing->>'projects' = 'all' OR v.sharing->'projects' ? $4)`,
      [credential.id, version.config.profiles ?? [], capability.model_profile, capability.project_id],
    );
    if (!rowCount) throw notAllowed();
  } else if (!(version.config.credentials ?? []).some(
    (c) => c.credential_id === credential.id && c.delivery === delivery,
  )) throw notAllowed();
}
