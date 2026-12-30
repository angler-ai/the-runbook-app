import { fetchWithTrace } from '@runbook/runner-shared/telemetry';
import type pg from 'pg';
import type { Config } from '@runbook/runner-shared/config';
import type { IngestKeyResponse, SealResponse, TestResponse } from '@runbook/runner-shared/contracts/internal';
import { CREDENTIAL_TYPES, type CredentialType } from '@runbook/runner-shared/credential-types';
import { HttpError } from '@runbook/runner-shared/http';
import { parseSealedBlob } from '@runbook/runner-shared/seal-client';
import { canAdministerGoogle, canRevokeUnrestricted, credentialInput, exposedCredential, requireUnrestrictedProjectAdmin, soleProject,
  unrestrictedAnthropicSecret, type CredentialDestination } from '@runbook/runner-vault/credential-metadata';
import { authorize } from '../authorize.ts';
import { createProposal } from './proposals.ts';
import { snapshotVaultTools } from './catalog.ts';
import { connectionWarnings } from './egress-warnings.ts';
import type { PublicRequest } from '../server.ts';

function invalid(): never {
  throw new HttpError(400, 'credential.invalid', 'invalid credential configuration');
}

export { credentialConfiguration } from '@runbook/runner-vault/credential-metadata';

/**
 * How long runner-api waits for the vault: a credential stored in an Anthropic
 * vault makes the vault call Anthropic (and, sealing, list the MCP server's
 * tools), each call bounded below this.
 */
export function vaultRelayTimeoutMs(operation: 'seal' | 'revoke' | 'destroy', storage: string): number {
  void operation;
  return storage === 'anthropic_vault' ? 27_000 : 10_000;
}

export function credentialState(current: { binding_hash: Buffer | null; status: string }, nextHash: Buffer): string {
  if (current.status === 'revoked') return 'revoked';
  return current.binding_hash?.equals(nextHash) ? current.status : 'needs_secret';
}

type CredentialRow = {
  id: string;
  name: string;
  type: string;
  config: unknown;
  groups: unknown;
  sharing: unknown;
  label: string;
  status: string;
  binding_hash: Buffer | null;
};

/** The vault never writes through a provider in the default workspace or with another workspace's key. */
const WORKSPACE_REFUSALS: Record<string, string> = {
  'provider.anthropic_default_workspace':
    'The provider must name its Anthropic workspace (wrkspc_…); the default workspace is never used. Nothing was stored.',
  'provider.anthropic_workspace_mismatch': 'The provider\'s Claude API key doesn\'t belong to its workspace. Nothing was stored.',
  'provider.anthropic_workspace_unverified':
    'The provider\'s Claude API endpoint didn\'t say which workspace its key belongs to. Nothing was stored.',
};

export function credentialResources(pool: pg.Pool, dependencies: Config, sync = async () => {}) {
  async function vault<T>(path: string, payload?: unknown, assertion?: NonNullable<PublicRequest['assertion']>, timeout = 10_000): Promise<T> {
    const response = await fetchWithTrace(`${dependencies.urls.vault}${path}`, {
      method: assertion || payload !== undefined ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${dependencies.outboundTokens.vault}`, 'content-type': 'application/json',
        ...(assertion && { 'runbook-assertion': assertion.token }) },
      ...(assertion ? { body: new Uint8Array(assertion.rawBody) } :
        payload === undefined ? {} : { body: JSON.stringify(payload) }),
      redirect: 'error', signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      if(path.startsWith('/internal/config-review/')){
        const failure=await response.json().catch(()=>null) as {error?:{code?:string;message?:string}}|null;
        if(failure?.error?.code && response.status<500)throw new HttpError(response.status,failure.error.code,failure.error.message??'Reload the credential.');
        throw new HttpError(503,'credential.vault_unavailable','Upgrade the vault before reviewing credential changes.');
      }
      if (path.startsWith('/internal/oauth/')) {
        const failure = await response.json().catch(() => null) as { error?: { code?: string } } | null;
        const messages: Record<string, string> = {
          'oauth.account_unavailable': 'The provider did not identify the account for confirmation.',
          'oauth.registration_refused': 'The provider declined client registration. Try confirming again.',
          'oauth.invalid_metadata': 'The provider did not advertise valid OAuth metadata with S256 support.',
          'oauth.destination_denied': 'The OAuth endpoint is not reachable under egress policy.',
          'oauth.binding_mismatch': 'The OAuth binding changed. Review the endpoints again.',
          'oauth.operation_conflict': 'This OAuth operation is no longer current.',
          'oauth.reconnect_required': 'Reconnect the MCP credential.',
          'oauth.client_secret_required': 'Seal the OAuth client secret again before reconnecting: it went to the Anthropic vault.',
          'credential.anthropic_vault_invalid': 'Anthropic vaults support OAuth clients using none, client_secret_basic or client_secret_post.',
          'anthropic.vault_unavailable': 'The Anthropic vault is unavailable or refused the write. Nothing was stored.',
          // A disconnect archives the connection under the revoke's rules: it's the disconnect that is retried.
          'credential.anthropic_vault_cleanup_pending': path.endsWith('/disconnect')
            ? 'A write to the Anthropic vault may have left a copy that could not be cleared yet. Try the disconnect again.'
            : 'A write to the Anthropic vault may have left a copy that could not be cleared yet. Try the revoke again.',
          'anthropic.vault_outcome_unknown':
            'The outcome of the Anthropic vault write is unknown: retry it, or revoke the credential to clear any copy.',
          ...WORKSPACE_REFUSALS,
        };
        const code = failure?.error?.code;
        if (code && Object.hasOwn(messages, code)) throw new HttpError(response.status, code, messages[code]!);
        const status = [400, 401, 403, 404, 409, 410, 422].includes(response.status) ? response.status : 502;
        throw new HttpError(status, 'credential.vault_unavailable', 'OAuth operation refused');
      }
      if (response.status === 429 && path.startsWith('/internal/test/')) {
        throw new HttpError(429, 'credential.test_rate_limited', 'Connection tests are rate limited.');
      }
      if (response.status === 403 && (path.startsWith('/internal/seal/') || path.startsWith('/internal/test/'))) {
        const failure = await response.json().catch(() => null) as { error?: { code?: string } } | null;
        if (failure?.error?.code?.startsWith('credential.anthropic_unrestricted_')) {
          throw new HttpError(403, failure.error.code, 'A project admin must acknowledge unrestricted networking in Runbook before sealing.');
        }
        if (failure?.error?.code === 'secret_manager.destination_not_allowed') {
          throw new HttpError(403, 'secret_manager.destination_not_allowed',
            'This destination is outside the deployment policy for the Secret Manager reference.');
        }
        if (failure?.error?.code === 'secret_manager.not_allowed') {
          throw new HttpError(403, 'secret_manager.not_allowed',
            'This resource, version, or credential type is outside the deployment policy for Secret Manager.');
        }
      }
      if (response.status === 400 && path.startsWith('/internal/seal/')) {
        const failure = await response.json().catch(() => null) as { error?: { code?: string } } | null;
        if (failure?.error?.code === 'seal.reference_mismatch') {
          throw new HttpError(400, 'seal.reference_mismatch', 'Seal the current Secret Manager reference to confirm it.');
        }
        if (failure?.error?.code === 'seal.secret_too_large') {
          throw new HttpError(400, 'seal.secret_too_large', 'A generic secret must be at most 16 KiB.');
        }
        if (failure?.error?.code === 'seal.placeholder') {
          throw new HttpError(400, 'seal.placeholder', 'A sandbox placeholder cannot be used as a credential.');
        }
      }
      if (response.status === 404 || response.status === 409 || response.status === 422 || response.status === 502 || response.status === 503) {
        const failure = await response.json().catch(() => null) as { error?: { code?: string } } | null;
        if (failure?.error?.code === 'credential.revoked') {
          throw new HttpError(409, 'credential.revoked', 'The credential is revoked. Re-create it to use it again.');
        }
        if (failure?.error?.code === 'credential.test_read_required') {
          throw new HttpError(422, 'credential.test_unavailable',
            'This connection cannot be tested because its rules allow no read request for this probe. ' +
            'Add a test with method GET or HEAD and a fixed read-only path on the first host.');
        }
        if (failure?.error?.code === 'credential.test_body_auth') {
          throw new HttpError(422, 'credential.test_unavailable',
            'This connection requires a JSON body and cannot be tested with a read request. ' +
            'Use a separate connection with header authentication and a GET or HEAD test.');
        }
        if (failure?.error?.code === 'credential.test_unavailable') {
          throw new HttpError(422, 'credential.test_unavailable', 'A secret without hosts cannot be tested.');
        }
        // Anthropic vault storage (design §6.6): the vault's own reasons, with fixed messages.
        const anthropic: Record<string, string> = {
          'credential.anthropic_vault_sharing': 'A credential stored in an Anthropic vault is shared with exactly one project.',
          'credential.anthropic_vault_provider': 'Anthropic vault storage needs a Claude API or Claude on Google Cloud provider.',
          'credential.anthropic_vault_immutable':
            'Storage, provider, vault, project, URL, secret name and hosts are fixed once written to an Anthropic vault: revoke and re-create.',
          'credential.anthropic_vault_write_pending':
            'A write to the Anthropic vault may have left a copy: the project, URL and hosts stay fixed until the secret is written again or the credential is revoked.',
          'credential.anthropic_vault_duplicate': 'The vault already holds a credential for this MCP server URL or secret name.',
          'credential.anthropic_vault_missing': 'The credential is gone from its Anthropic vault: revoke it and create it again.',
          'anthropic.vault_full': 'The vault holds 20 credentials. Choose or create another vault.',
          'anthropic.vault_not_found': 'The project has no Anthropic vault with that name.',
          'anthropic.vault_unavailable': 'The Anthropic vault is unavailable or refused the write. Nothing was stored.',
          'credential.anthropic_vault_cleanup_pending':
            'A write to the Anthropic vault may have left a copy that could not be cleared yet. Try the revoke again.',
          'anthropic.vault_outcome_unknown':
            'The outcome of the Anthropic vault write is unknown: retry it, or revoke the credential to clear any copy.',
          ...WORKSPACE_REFUSALS,
        };
        const code = failure?.error?.code;
        if (code && Object.hasOwn(anthropic, code)) throw new HttpError(response.status, code, anthropic[code]!);
      }
      if ((response.status === 400 || response.status === 403) &&
          path.startsWith('/internal/credential-')) {
        const failure = await response.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
        const code = failure?.error?.code;
        if (code?.startsWith('credential.anthropic_unrestricted_')) {
          throw new HttpError(response.status, code, failure?.error?.message ?? 'Unrestricted Anthropic vault networking refused.');
        }
      }
      const status = [400, 401, 403, 404, 409, 410, 422].includes(response.status) ? response.status : 502;
      throw new HttpError(status, 'credential.vault_unavailable', 'credential operation refused');
    }
    return response.status === 204 ? undefined as T : await response.json() as T;
  }

  const handle = async ({ method, claims, body, assertion, proposeOnly }: PublicRequest, segments: string[]) => {
    const identifier = segments[4];
    const operation = segments[5];
    const write = method !== 'GET';
    const resource = { kind: 'org' } as const;
    const isAdmin = claims.org_role === 'owner' || claims.org_role === 'admin';
    const revoking = method === 'POST' && operation === 'revoke';
    const action = revoking ? 'operate' : !write ? 'read' : operation === 'secrets' ? 'secret' : 'widen';
    const projectAdmin = Object.values(claims.project_roles).includes('admin');
    const metadata = !operation && (method === 'POST' || method === 'PATCH');
    const change = metadata ? credentialInput(body) : undefined;
    const current = method === 'PATCH' && change && identifier
      ? (await pool.query<CredentialDestination>(
        "SELECT type, storage, config, sharing FROM credentials WHERE id = $1 AND org_id = $2 AND scope = 'org' AND deleted_at IS NULL",
        [identifier, claims.org_id],
      )).rows[0] : undefined;
    const unrestricted = change && unrestrictedAnthropicSecret(change, current);
    const project = unrestricted ? soleProject(change.sharing ?? current?.sharing) : undefined;
    let access = authorize(claims, action, resource);
    if (unrestricted) {
      if (claims.principal === 'human') {
        requireUnrestrictedProjectAdmin(claims, project);
        access = 'allow';
      } else {
        access = project ? authorize(claims, 'widen', { kind: 'agent', projectId: project }) : 'deny';
        if (access === 'proposal' && current?.storage === 'anthropic_vault') {
          const source = soleProject(current.sharing);
          if (!source || authorize(claims, 'widen', { kind: 'agent', projectId: source }) !== 'proposal') access = 'deny';
        }
      }
    }
    if (metadata && canAdministerGoogle(claims, change?.type ?? current?.type, change?.sharing ?? current?.sharing) &&
        (!current || (current.type === 'google-identity' && soleProject(current.sharing) === soleProject(change?.sharing ?? current.sharing)))) {
      access = 'allow';
    }
    if (method === 'POST' && operation === 'test' && access === 'deny' && projectAdmin && identifier) {
      const { rows: [credential] } = await pool.query<{ type: string; sharing: unknown }>(
        'SELECT type, sharing FROM credentials WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL', [identifier, claims.org_id]);
      if (credential && canAdministerGoogle(claims, credential.type, credential.sharing)) access = 'allow';
    }
    const projectSeal = action === 'secret' && access === 'deny' && projectAdmin && claims.principal === 'human' &&
      Boolean(claims.session_hash) && claims.scopes.includes('runner:admin');
    // A project admin can revoke a credential owned by their project.
    // Check its scope under the same lock as the revocation.
    const checkProject = (revoking || (method === 'DELETE' && !operation)) && claims.scopes.includes('runner:admin') &&
      projectAdmin;
    if (access === 'deny' && !checkProject && !projectSeal) throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
    if (access === 'proposal') {
      if (!change) {
        throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
      }
      const { unrestricted_ack: _ack, ...diff } = change;
      if (diff.label !== undefined && project) throw new HttpError(403,'auth.browser_session_required','Ask a credential administrator to set the label.');
      return { status: 202, body: await createProposal(pool, claims, {
        kind: 'credential.change', targetType: 'credential', targetId: identifier ?? null, projectId: project, diff,
      }) };
    }

    if (segments[3] === 'ingest-key') {
      if (claims.principal !== 'human' || (!isAdmin && !(projectAdmin && claims.scopes.includes('runner:admin')))) throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
      return { body: await vault<IngestKeyResponse>('/internal/ingest-key') };
    }
    if (method === 'GET') {
      const projects = Object.keys(claims.project_roles);
      const result = await pool.query<CredentialRow>(
        `SELECT ${exposedCredential} FROM credentials WHERE org_id = $1 AND deleted_at IS NULL AND ($2::text IS NULL OR id = $2)
           AND ($3 OR sharing->>'projects' = 'all' OR (sharing->'projects') ?| $4::text[])
           ORDER BY name LIMIT 1000`,
        [claims.org_id, identifier ?? null, isAdmin, projects],
      );
      const rows = isAdmin ? result.rows : result.rows.flatMap((row) => {
        const shared = (row.sharing as { projects?: unknown } | null)?.projects;
        const visible = projects.filter((project) => shared === 'all' || (Array.isArray(shared) && shared.includes(project)));
        return visible.length ? [{ ...row, sharing: { projects: visible } }] : [];
      });
      if (!identifier) return { body: { items: rows } };
      return rows[0] ? { status: 200, body: { ...rows[0], ...await connectionWarnings(pool, claims.org_id, identifier) } } : { status: 404, body: undefined };
    }

    if (identifier && (revoking || (method === 'DELETE' && !operation))) {
      const destroy = method === 'DELETE';
      const { rows: [credential] } = await pool.query<{
        project_id: string | null; storage: string; type: string; status: string; config: unknown; sharing: unknown;
      }>(
        'SELECT project_id, storage, type, status, config, sharing FROM credentials WHERE id = $1 AND org_id = $2 AND deleted_at IS NULL',
        [identifier, claims.org_id],
      );
      if (!credential) throw new HttpError(404, 'credential.not_found', 'credential unavailable');
      // An unrestricted Anthropic secret is org-scoped but belongs to its sole
      // shared project: revoking must never be harder than enabling it.
      const unrestrictedProject = unrestrictedAnthropicSecret(
        { storage: credential.storage, type: credential.type, config: credential.config })
        ? soleProject(credential.sharing) : undefined;
      const projectRevoke = canAdministerGoogle(claims, credential.type, credential.sharing) || canRevokeUnrestricted(claims, {
        type: credential.type, storage: credential.storage, config: credential.config, sharing: credential.sharing,
      });
      const projectOperate = credential.project_id !== null &&
        authorize(claims, 'operate', { kind: 'agent', projectId: credential.project_id }) === 'allow';
      // A project admin's agent can ask a person to revoke this secret
      // whenever the agent lacks direct access to it.
      const projectPropose = revoking && claims.principal === 'agent' && unrestrictedProject !== undefined &&
        claims.scopes.includes('runner:admin') && Object.hasOwn(claims.project_roles, unrestrictedProject) &&
        claims.project_roles[unrestrictedProject] === 'admin' && access !== 'allow' && !projectOperate;
      if (access !== 'allow' && !projectRevoke && !projectPropose && !projectOperate) {
        throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
      }
      if (proposeOnly || projectPropose) {
        // Active Runbook-managed OAuth revocation requires a human OAuth disconnect.
        if (credential.type === 'mcp-oauth' && credential.storage !== 'anthropic_vault' && credential.status !== 'revoked') {
          throw new HttpError(403, 'auth.browser_session_required', 'Disconnect this OAuth credential in the browser first.');
        }
        const proposalProject = credential.project_id ?? unrestrictedProject;
        return { status: 202, body: await createProposal(pool, claims, {
          kind: 'credential.change', targetType: 'credential', targetId: identifier,
          ...(access !== 'allow' && proposalProject && { projectId: proposalProject }),
          diff: { operation: 'revoke' },
        }) };
      }
      if (!assertion) throw new HttpError(401, 'assertion.invalid', 'invalid runner assertion');
      try {
        await vault<void>(`/internal/credentials/${identifier}/${destroy ? 'destroy' : 'revoke'}`, undefined, assertion,
          vaultRelayTimeoutMs(destroy ? 'destroy' : 'revoke', credential.storage));
        return { status: 204 };
      } finally {
        await sync();
      }
    }

    const input = body as Record<string, unknown> | undefined;
    if (identifier && operation === 'test') {
      if (!assertion) throw new HttpError(401, 'assertion.invalid', 'invalid runner assertion');
      const credential = await pool.query('SELECT 1 FROM credentials WHERE id = $1 AND org_id = $2', [identifier, claims.org_id]);
      if (!credential.rowCount) throw new HttpError(404, 'credential.not_found', 'credential unavailable');
      return { body: await vault<TestResponse>(`/internal/test/${identifier}`, undefined, assertion) };
    }
    if (identifier && operation === 'secrets') {
      if (!assertion) throw new HttpError(401, 'assertion.invalid', 'invalid runner assertion');
      if (!input || typeof input.blob !== 'string') invalid();
      const field = segments[6];
      try {
        const sealed = parseSealedBlob(input.blob);
        if (sealed.org_id !== claims.org_id || sealed.credential_id !== identifier || sealed.field !== field) invalid();
      } catch {
        invalid();
      }
      const { rows: [credential] } = await pool.query<CredentialDestination & { type: CredentialType }>(
        'SELECT type, storage, config, sharing FROM credentials WHERE id = $1 AND org_id = $2 AND status <> $3',
        [identifier, claims.org_id, 'revoked'],
      );
      if (projectSeal) {
        const project = credential && unrestrictedAnthropicSecret({}, credential) ? soleProject(credential.sharing) : undefined;
        requireUnrestrictedProjectAdmin(claims, project); // The vault repeats this check under the seal lock.
      }
      const fields = credential && CREDENTIAL_TYPES[credential.type]?.secretFields.map(({ name }) => name);
      if (!credential || !field || !fields) invalid();
      if (!fields.includes(field)) {
        // Name the valid fields; echo the requested one only when it is a plain field name.
        const named = /^[a-z][a-z0-9_]{0,63}$/.test(field) ? ` "${field}"` : ' with that name';
        throw new HttpError(400, 'credential.invalid', `${credential.type} credentials have no secret field${named}; ` +
          `use ${fields.map((name) => `"${name}"`).join(' or ')}`);
      }
      // An Anthropic vault write lists the server's tools and calls Anthropic: the vault bounds each call below this.
      const result = await vault<SealResponse>(`/internal/seal/${identifier}/${field}`, undefined, assertion,
        vaultRelayTimeoutMs('seal', credential.storage));
      if (result.credential_id !== identifier || result.field !== field || !Number.isSafeInteger(result.version)) {
        throw new HttpError(502, 'credential.vault_unavailable', 'credential operation refused');
      }
      if (result.tools_status === 'discovered') await snapshotVaultTools(pool, identifier, claims.user_id);
      // Written to an Anthropic vault: its key joined the vault, which Anthropic agents' directory ceilings list.
      if (credential.storage === 'anthropic_vault') await sync();
      return { body: result };
    }
    if (operation || (method !== 'POST' && method !== 'PATCH')) {
      throw new HttpError(501, 'route.unavailable', 'runner route unavailable');
    }
    if (!assertion) throw new HttpError(401, 'assertion.invalid', 'invalid runner assertion');
    const row = await vault<CredentialRow>(identifier ? `/internal/credential-metadata/${identifier}` : '/internal/credential-metadata',
      undefined, assertion);
    await sync();
    return { status: identifier ? 200 : 201, body: { ...row, ...await connectionWarnings(pool, claims.org_id, row.id) } };
  };
  return Object.assign(handle, {
    async oauth(request: PublicRequest, id: string, operation: string) {
      const { assertion, claims } = request;
      if (!assertion || claims.principal !== 'human' || !claims.scopes.includes('runner:admin') ||
          (claims.org_role !== 'admin' && claims.org_role !== 'owner')) {
        throw new HttpError(403, 'auth.denied', 'OAuth operation refused');
      }
      const body = await vault<{ pending_purge?: boolean; tools_status?: string; anthropic_archived?: boolean }>(
        `/internal/oauth/${id}/${operation}`, undefined, assertion, 27_000);
      // Design §6.6: a confirmed Anthropic vault connection's tools, listed by the vault process, become a snapshot to review.
      if (operation === 'oauth-confirm' && body.tools_status === 'discovered') await snapshotVaultTools(pool, id, claims.user_id);
      // A confirmed vault-stored connection is written to its Anthropic vault: the directory lists its key.
      if (operation === 'oauth-confirm' && body.tools_status !== undefined) await sync();
      // A disconnected vault-stored connection is archived there: its key leaves the directory.
      if (operation === 'disconnect' && body.anthropic_archived !== undefined) await sync();
      return { status: operation === 'disconnect' && body.pending_purge ? 202 : 200, body };
    },
    async review(request:PublicRequest){
      if(!request.assertion)throw new HttpError(401,'assertion.invalid','Missing assertion.');
      return vault<{body?:unknown;status:number;etag?:string}>(request.target.replace('/runner/v1/','/internal/'),undefined,request.assertion);
    },
    async applyRevocation(request: PublicRequest, id: string) {
      if (!request.assertion) throw new HttpError(401, 'assertion.invalid', 'invalid runner assertion');
      await vault<void>(`/internal/credential-proposals/${id}/revoke`, undefined, request.assertion);
    },
    async approve(request: PublicRequest, id: string) {
      const { rows: [proposal] } = await pool.query<{ project_id: string | null }>(
        "SELECT project_id FROM proposals WHERE id = $1 AND kind = 'credential.change'", [id]);
      if (proposal?.project_id) requireUnrestrictedProjectAdmin(request.claims, proposal.project_id);
      else if (authorize(request.claims, 'approve', { kind: 'org' }) !== 'allow') {
        throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
      }
      if (!request.assertion) throw new HttpError(401, 'assertion.invalid', 'invalid runner assertion');
      await vault<void>(`/internal/credential-proposals/${id}/approve`, undefined, request.assertion);
      await sync();
      return { status: 204 };
    },
  });
}
