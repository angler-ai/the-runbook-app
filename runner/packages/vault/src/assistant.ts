import type pg from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { assistantReleaseId, CALL_ID, type AssistantRequest } from '@runbook/runner-shared/contracts/assistant';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { nativeModelSettings } from '@runbook/runner-shared/native-model';
import { modelLimits, pricedProfile, type ProfileRow } from '@runbook/runner-shared/model-pricing';
import { withTransaction } from '@runbook/runner-shared/db';
import { vertexBinding } from '@runbook/runner-shared/vertex-binding';
import { groupAllowed } from './types/index.ts';
import { audit } from './audit.ts';
import { VaultError } from './errors.ts';
import type { ReleaseService } from './releases.ts';
import { ATTACHED_VERTEX_FIELD } from './vertex-identity.ts';

const unavailable = () =>
  new VaultError(
    403,
    'assistant.profile_unavailable',
    'Choose a native group, profile, provider and model credential shared with the whole organization.',
  );

async function select(
  service: ReleaseService,
  org: string,
  input: AssistantRequest,
  db: pg.Pool | pg.PoolClient = service.d.pool,
) {
  const { vertex } = service.d;
  const {
    rows: [row],
  } = await db.query<ProfileRow>(
    `
    SELECT p.id,p.name,p.model,p.options,v.type,v.auth,v.endpoint,v.models,v.credential_id,
      v.attached_binding_id,v.project_id,v.region
    FROM profiles p JOIN providers v ON v.id=p.provider_id JOIN groups g ON g.group_id=$1
    WHERE p.id=$2 AND g.kind='native' AND g.all_projects AND EXISTS (SELECT FROM runners WHERE group_id=g.group_id)
      AND p.sharing->>'projects'='all' AND v.sharing->>'projects'='all'
      AND ((v.auth='attached' AND v.credential_id IS NULL AND v.type IN ('vertex','vertex-gemini'))
        OR (v.auth='stored' AND v.type IN ('anthropic','openai-compatible','vertex-gemini')
          AND EXISTS (SELECT FROM credentials c WHERE c.id=v.credential_id AND c.org_id=$3
            AND c.scope='org' AND c.storage='runbook' AND c.status='active' AND c.type='model-provider'
            AND c.sharing->>'projects'='all' AND c.delivery ? 'model'
            AND (c.groups='"all"'::jsonb OR c.groups ? g.group_id)
            AND c.binding->>'provider'=v.type AND c.binding->>'endpoint'=v.endpoint
            AND NOT EXISTS (SELECT FROM providers a WHERE a.type='anthropic-api' AND a.credential_id=c.id)
            AND NOT EXISTS (SELECT FROM environment_versions e WHERE e.config->>'environment_key_credential_id'=c.id))))`,
    [input.group_id, input.profile_id, org],
  );
  if (!row || !row.endpoint) throw unavailable();
  const attached = row.auth === 'attached';
  const credential = attached ? row.attached_binding_id : row.credential_id;
  const binding = attached ? vertexBinding(row.type, row.project_id, row.region) : undefined;
  if (!credential || (attached && (!vertex || binding?.endpoint !== row.endpoint))) throw unavailable();
  const target = binding && vertex!.assertTarget(row.type, row.project_id, row.region);
  const profile = pricedProfile(
    row,
    credential,
    binding,
    modelLimits(row.type, row.model).max_output_tokens ?? Number.MAX_SAFE_INTEGER,
  );
  if (!profile) throw unavailable();
  return { profile, target };
}

export async function assistantRelease(
  service: ReleaseService,
  claims: UserAssertionClaims,
  body: unknown,
  stream: boolean,
  signal?: AbortSignal,
) {
  const input = body as AssistantRequest;
  if (
    !input ||
    typeof input.group_id !== 'string' ||
    typeof input.profile_id !== 'string' ||
    (stream && (!CALL_ID.test(input.call_id) || !input.request))
  )
    throw unavailable();
  const selection = await select(service, claims.org_id, input).catch((error) => {
    if (!stream && error instanceof VaultError) return undefined;
    throw error;
  });
  if (!selection) return { ok: false, provider: '', model: '', reason: unavailable().message };
  const { profile, target } = selection;
  const { effort } = nativeModelSettings(profile.provider, profile.model, profile.name, profile.effort);
  const result = {
    ok: true,
    provider: profile.provider,
    model: profile.model,
    effort,
    ...modelLimits(profile.provider, profile.model, profile.maxOutputTokens),
  };
  if (!stream) return result;

  const { pool, vertex, secrets, gateway, now } = service.d;
  const step = 'assistant:' + input.call_id;
  const id = assistantReleaseId(input.call_id);
  const expiry = now().getTime() + 600_000;
  const credentialId = profile.credentialId;
  const access = target && (await vertex!.access(target.serviceAccount, expiry));
  const opened = !access ? await secrets.openForRelease({ credentialId, field: 'api_key' }) : undefined;
  let recorded = false;
  try {
    const binding = access ? { ...target!.binding } : opened!.binding;
    const expires = new Date(access?.expiresAt ?? expiry);
    const version = opened?.version ?? 1;
    if (
      (opened && !groupAllowed(opened.groups, input.group_id)) ||
      binding.provider !== profile.provider ||
      binding.endpoint !== profile.endpoint
    )
      throw unavailable();
    signal?.throwIfAborted();
    await withTransaction(pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,7419006))', [credentialId]);
      if (!isDeepStrictEqual(selection, await select(service, claims.org_id, input, client))) throw unavailable();
      await client.query(
        `INSERT INTO releases(id,step_run_id,group_id,credential_id,field,credential_version,
        delivery,status,expires_at,created_at) VALUES ($1,$8,$2,$3,$4,$5,'model','live',$6,$7)`,
        [id, input.group_id, credentialId, opened?.field ?? ATTACHED_VERTEX_FIELD, version, expires, now(), step],
      );
      await audit(client, {
        actor: { kind: 'user', id: claims.user_id },
        action: 'credential.released',
        resource_type: 'credential',
        resource_id: credentialId,
        group_id: input.group_id,
        runner_id: null,
        detail: { release_id: id, step_run_id: step, delivery: 'model', version },
      });
    });
    recorded = true;
    signal?.throwIfAborted();
    await gateway.push({
      release_id: id,
      step_run_id: step,
      credential_id: credentialId,
      delivery: 'model',
      binding,
      assistant: { profile, requestHash: claims.bh },
      material: access?.material ?? { fields: { api_key: opened!.value.toString('utf8') } },
      expires_at: expires.toISOString(),
    });
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    if (recorded) await service.renewer.withdraw(id, 'assistant.release_failed', true);
    throw error;
  } finally {
    opened?.value.fill(0);
  }
}

export async function endAssistant(service: ReleaseService, callId: string) {
  if (!CALL_ID.test(callId)) throw unavailable();
  const id = assistantReleaseId(callId);
  const { pool, now } = service.d;
  const ended = await pool.query(
    `UPDATE releases SET status='expired',ended_at=$2,removal_state='requested',
    removal_requested_at=$2 WHERE id=$1 AND step_run_id=$3 AND claim_id IS NULL AND status='live'`,
    [id, now(), 'assistant:' + callId],
  );
  if (ended.rowCount && (await service.renewer.removeAtGateway(id)))
    await pool.query("UPDATE releases SET removal_state='acknowledged',removal_settled_at=$2 WHERE id=$1", [id, now()]);
}
