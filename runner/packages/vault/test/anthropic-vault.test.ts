// Anthropic vault storage (design §6.6): a credential stored in a named
// Managed Agents vault of its project. The owner seals the secret to the vault
// process exactly as today; the vault process lists the MCP server's tools
// with it (through the gateway's egress), writes it to Anthropic with the
// provider's key (or its Google identity) and keeps no copy. runner-api's
// database keeps only metadata, the Anthropic IDs and the tool list.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeManagedAgents } from '@runbook/runner-anthropic/test-utils/fake-ma';
import { FakeCore } from '@runbook/runner-shared/test-utils/fake-core';
import { FakeGateway } from '@runbook/runner-shared/test-utils/fake-gateway';
import { hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { sealSecret } from '@runbook/runner-shared/seal-client';
import { VAULT_SDK_TIMEOUT_MS, vaultSdkClient } from '../src/anthropic-vault-client.ts';
import {
  ANTHROPIC_GROUP, CLAUDE_KEY, GROUP, type Harness, insertClaudeProvider, type Json, ORG, RUNNER, startHarness, TOKENS,
} from './helpers.ts';

const KEY = CLAUDE_KEY;
const SECRET = 'fake-linear-token-SSSSSSSSSSSSSSSSSSSSSSSS';
const ROTATED = 'fake-linear-token-RRRRRRRRRRRRRRRRRRRRRRRR';
const TOOLS = [{ name: 'search', inputSchema: { type: 'object' } }, { name: 'create_issue', inputSchema: { type: 'object' } }];
const OWNER = { org_role: 'owner' as const };

describe.skipIf(!hasTestDatabase)('Anthropic vault storage', () => {
  let h: Harness;
  let core: FakeCore;
  let gateway: FakeGateway;
  let ma: FakeManagedAgents;
  let googleTokens = 0;
  // One admin pool per test: each `h.db.admin()` opens a new pool, and the full-vault test makes dozens of queries.
  let adminPool: ReturnType<Harness['db']['admin']> | undefined;
  const admin = () => (adminPool ??= h.db.admin());

  beforeEach(async () => {
    const clock = { now: Date.now() };
    core = await new FakeCore({ now: () => clock.now, releaseToken: TOKENS.release }).start();
    gateway = await new FakeGateway(TOKENS.gateway).start();
    ma = new FakeManagedAgents();
    await ma.start();
    googleTokens = 0;
    adminPool = undefined;
    h = await startHarness({
      clock, core: { baseUrl: core.url, releaseToken: TOKENS.release }, gateway: { baseUrl: gateway.url, token: TOKENS.gateway },
      anthropic: { tokenProvider: async () => { googleTokens += 1; return 'fake-google-access-token'; } },
    });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await h?.close();
    await core?.close();
    await gateway?.close();
    await ma?.stop();
  });

  /** An `anthropic-api` provider whose key is sealed in Runbook's vault and whose endpoint is the fake. */
  async function claudeProvider(id = 'prov_claude') {
    ma.keyLabels.set(KEY, 'claude');
    return insertClaudeProvider(h, await ma.start(), id);
  }

  /** Create a credential's metadata as runner-api forwards it (`POST /runner/v1/credentials`). */
  async function create(body: Record<string, unknown>) {
    return h.call('POST', '/internal/credential-metadata', { groups: [ANTHROPIC_GROUP], label: 'read', ...body });
  }

  async function seal(id: string, field: string, value: string, expectedVersion = 0, claims?: Parameters<Harness['call']>[4]) {
    const { rows: [row] } = await admin().query<{ binding_hash: Buffer }>('SELECT binding_hash FROM credentials WHERE id = $1', [id]);
    const ingest = (await h.call('GET', '/internal/ingest-key')).json;
    const blob = await sealSecret(ingest, { orgId: ORG, credentialId: id, field, expectedVersion,
      bindingHash: row!.binding_hash, value, now: h.clock.now });
    return h.call('POST', '/internal/seal', { blob }, TOKENS.api, claims);
  }

  const bearer = (name: string, provider: string, projects: unknown = ['pr_ops'], extra: Record<string, unknown> = {}) =>
    create({ name, type: 'mcp-bearer', config: { url: `https://mcp.example/${name}` }, sharing: { projects },
      storage: 'anthropic_vault', provider_id: provider, ...extra });
  const versions = async (id: string) => (await admin().query(
    'SELECT count(*)::int AS n FROM credential_secret_versions WHERE credential_id = $1 AND destroyed_at IS NULL', [id])).rows[0].n as number;
  const stored = async (id: string) => (await admin().query(
    `SELECT status, storage, provider_id, anthropic_vault_id, anthropic_credential_id, anthropic_vault_name, anthropic_tools,
       anthropic_tools_status, secret_meta FROM credentials WHERE id = $1`, [id])).rows[0] as Json;
  const audits = async (id: string) => (await admin().query(
    'SELECT action, detail FROM audit_log WHERE resource_id = $1 ORDER BY seq', [id])).rows as Json[];
  const vaultCredential = (id: string) => [...ma.vaultCredentials.values()].find((c) => c.id === id);
  const activeIn = (vaultId: string) => [...ma.vaultCredentials.values()].filter((c) => c.vault_id === vaultId && !c.archived_at);
  const newVault = (provider: string, name: string, project = 'pr_ops') =>
    h.call('POST', '/internal/anthropic/vaults', { provider_id: provider, project_id: project, name });

  it('anthropic_vault_credential_writes_secret_to_anthropic_and_keeps_no_copy', async () => {
    const provider = await claudeProvider();
    gateway.mcpTools.set('https://mcp.example/linear', TOOLS);
    const created = await bearer('linear', provider);
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({ storage: 'anthropic_vault', provider_id: provider, status: 'needs_secret',
      anthropic_vault_name: 'default' });

    const sealed = await seal(created.json.id, 'token', SECRET);
    expect(sealed.status).toBe(200);
    expect(sealed.json).toEqual({ credential_id: created.json.id, field: 'token', version: 1, tools_status: 'discovered' });

    // Anthropic holds the secret, in the project's `default` vault (created on first use), under the provider's key.
    const row = await stored(created.json.id);
    expect(row).toMatchObject({ status: 'active', storage: 'anthropic_vault', provider_id: provider, anthropic_vault_name: 'default',
      anthropic_tools_status: 'discovered', anthropic_tools: TOOLS });
    expect(vaultCredential(row.anthropic_credential_id)).toMatchObject({ vault_id: row.anthropic_vault_id,
      metadata: { runbook_credential_id: created.json.id },
      auth: { type: 'static_bearer', mcp_server_url: 'https://mcp.example/linear', token: SECRET } });
    expect(ma.vaults.get(row.anthropic_vault_id)).toMatchObject({ display_name: 'runbook-pr_ops-default' });
    expect(ma.requests.filter((r) => r.path.startsWith('/v1/vaults')).every((r) => r.key === 'claude')).toBe(true);

    // The tools were listed with the in-memory secret through the gateway, whose material is gone afterwards.
    expect(gateway.discoveries).toEqual([expect.objectContaining({ url: 'https://mcp.example/linear', secret: SECRET })]);
    expect(gateway.material.size).toBe(0);

    // No copy here: no secret version, nothing in the row, the audit log or the logs.
    expect(await versions(created.json.id)).toBe(0);
    expect(JSON.stringify(row)).not.toContain(SECRET);
    const entries = await audits(created.json.id);
    expect(entries.find((e) => e.action === 'credential.anthropic_vault_written')!.detail).toMatchObject({
      field: 'token', operation: 'create', anthropic_vault_id: row.anthropic_vault_id,
      anthropic_credential_id: row.anthropic_credential_id, provider_id: provider });
    expect(JSON.stringify((await admin().query('SELECT detail FROM audit_log')).rows)).not.toContain(SECRET);
    expect(h.logs.text()).not.toContain(SECRET);
    expect(h.logs.text()).not.toContain(KEY);
    const { rows: [vault] } = await admin().query(
      'SELECT provider_id, project_id, kind, name, credential_count FROM anthropic_vaults WHERE id = $1', [row.anthropic_vault_id]);
    expect(vault).toEqual({ provider_id: provider, project_id: 'pr_ops', kind: 'owned', name: 'default', credential_count: 1 });

    // Discovery failing doesn't fail the write: the credential is stored with its tools unknown.
    const quiet = await bearer('quiet', provider);
    const unknown = await seal(quiet.json.id, 'token', SECRET);
    expect(unknown.status).toBe(200);
    expect(unknown.json.tools_status).toBe('unknown');
    expect(await stored(quiet.json.id)).toMatchObject({ status: 'active', anthropic_tools_status: 'unknown', anthropic_tools: null });
  });

  it('rotate_updates_and_revoke_archives', async () => {
    const provider = await claudeProvider();
    gateway.mcpTools.set('https://mcp.example/linear', TOOLS);
    const { json: { id } } = await bearer('linear', provider);
    expect((await seal(id, 'token', SECRET)).status).toBe(200);
    const first = await stored(id);

    // A stale expected version is refused, as for a Runbook-stored secret.
    expect((await seal(id, 'token', ROTATED, 0)).status).toBe(409);
    gateway.mcpTools.set('https://mcp.example/linear', [TOOLS[0]]);
    const rotated = await seal(id, 'token', ROTATED, 1);
    expect(rotated.status).toBe(200);
    expect(rotated.json.version).toBe(2);
    const second = await stored(id);
    // The same Anthropic credential, updated in place; the tools are listed again with the new secret.
    expect(second.anthropic_credential_id).toBe(first.anthropic_credential_id);
    expect(vaultCredential(first.anthropic_credential_id)!.auth.token).toBe(ROTATED);
    expect(second.anthropic_tools).toEqual([TOOLS[0]]);
    expect(gateway.discoveries.map((d) => d.secret)).toEqual([SECRET, ROTATED]);
    expect(await versions(id)).toBe(0);

    // Once written, the URL (Anthropic's key) is fixed: revoke and re-create to change it.
    const moved = await h.call('POST', `/internal/credential-metadata/${id}`, { config: { url: 'https://mcp.example/other' } });
    expect(moved.status).toBe(409);
    expect(moved.json.error.code).toBe('credential.anthropic_vault_immutable');

    // Revoke archives it at Anthropic (which purges the secret) and frees its place in the vault.
    expect((await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false })).status).toBe(204);
    const remote = vaultCredential(first.anthropic_credential_id)!;
    expect(remote.archived_at).not.toBeNull();
    expect(remote.auth.token).toBeUndefined();
    expect((await stored(id)).status).toBe('revoked');
    const { rows: [vault] } = await admin().query('SELECT credential_count FROM anthropic_vaults WHERE id = $1',
      [first.anthropic_vault_id]);
    expect(vault.credential_count).toBe(0);
    expect((await audits(id)).map((e) => e.action)).toEqual(expect.arrayContaining(['credential.anthropic_vault_written',
      'credential.anthropic_vault_archived', 'credential.revoked']));

    // A credential already gone at Anthropic (404) counts as archived.
    const { json: { id: gone } } = await bearer('gone', provider);
    expect((await seal(gone, 'token', SECRET)).status).toBe(200);
    ma.vaultCredentials.delete((await stored(gone)).anthropic_credential_id);
    expect((await h.call('POST', '/internal/revoke', { credential_id: gone, destroy: false })).status).toBe(204);
    expect((await stored(gone)).status).toBe('revoked');
  });

  it('requires a project admin browser acknowledgment to enable unrestricted networking', async () => {
    const provider = await claudeProvider();
    const target = '/internal/credential-metadata';
    const body = { name: 'unrestricted', type: 'secret', config: {}, sharing: { projects: ['pr_ops'] },
      storage: 'anthropic_vault', provider_id: provider, secret_name: 'ANY_HOST_KEY' };
    const projectAdmin = { org_role: 'member', project_roles: { pr_ops: 'admin' }, session_hash: 'browser-session' } as const;
    const write = (ack?: boolean, claims: Parameters<Harness['call']>[4] = projectAdmin) =>
      h.call('POST', target, { ...body, unrestricted_ack: ack }, TOKENS.api, claims);
    expect((await write(true, { ...projectAdmin, org_role: 'admin', project_roles: { pr_ops: 'editor' } })).status).toBe(403);
    expect((await write(true, { ...projectAdmin, org_role: 'admin', session_hash: undefined })).status).toBe(403);
    const missing = await write();
    expect(missing.status).toBe(400);
    expect(missing.json.error.code).toBe('credential.anthropic_unrestricted_ack_required');
    const created = await write(true);
    expect(created.status).toBe(200);
    expect(await audits(created.json.id)).toContainEqual({
      action: 'credential.anthropic_unrestricted_enabled', detail: { project_id: 'pr_ops' },
    });
    expect((await seal(created.json.id, 'value', SECRET, 0, projectAdmin)).status).toBe(200);
    expect(vaultCredential((await stored(created.json.id)).anthropic_credential_id)!.auth).toMatchObject({
      type: 'environment_variable', networking: { type: 'unrestricted' },
    });
  });

  it('project_admin_revokes_and_deletes_their_unrestricted_secret', async () => {
    const provider = await claudeProvider();
    const projectAdmin = { org_role: 'member', project_roles: { pr_ops: 'admin' }, session_hash: 'browser-session' } as const;
    const enable = async (name: string, secretName: string) => {
      const created = await h.call('POST', '/internal/credential-metadata', {
        name, type: 'secret', config: {}, sharing: { projects: ['pr_ops'] },
        storage: 'anthropic_vault', provider_id: provider, secret_name: secretName, unrestricted_ack: true,
      }, TOKENS.api, projectAdmin);
      expect(created.status).toBe(200);
      const id = created.json.id as string;
      expect((await seal(id, 'value', SECRET, 0, projectAdmin)).status).toBe(200);
      return id;
    };
    const revoke = (id: string, claims: Parameters<Harness['call']>[4], destroy = false) =>
      h.call('POST', '/internal/revoke', { credential_id: id, destroy }, TOKENS.api, claims);

    const id = await enable('revocable', 'REVOKE_ME_KEY');
    expect((await revoke(id, { ...projectAdmin, project_roles: { other: 'admin' } })).status).toBe(403);
    expect((await revoke(id, { ...projectAdmin, project_roles: { pr_ops: 'editor' } })).status).toBe(403);
    expect((await revoke(id, { ...projectAdmin, session_hash: undefined })).status).toBe(403);
    expect((await stored(id)).status).toBe('active');
    expect((await revoke(id, projectAdmin)).status).toBe(204);
    expect((await stored(id)).status).toBe('revoked');
    expect(vaultCredential((await stored(id)).anthropic_credential_id)!.archived_at).not.toBeNull();
    expect((await audits(id)).map((entry) => entry.action)).toContain('credential.revoked');

    const deleted = await enable('deletable', 'DELETE_ME_KEY');
    expect((await revoke(deleted, projectAdmin, true)).status).toBe(204);
    const { rows: [gone] } = await admin().query('SELECT status, deleted_at FROM credentials WHERE id = $1', [deleted]);
    expect(gone.status).toBe('revoked');
    expect(gone.deleted_at).not.toBeNull();
    expect((await audits(deleted)).map((entry) => entry.action)).toContain('credential.deleted');

    // An org admin needs no project role, as before.
    const orgs = await enable('org-revocable', 'ORG_REVOKE_KEY');
    expect((await revoke(orgs, OWNER)).status).toBe(204);
    expect((await stored(orgs)).status).toBe('revoked');
  });

  it('gates turning a host-restricted draft into an unrestricted credential', async () => {
    const provider = await claudeProvider();
    const created = await create({ name: 'draft', type: 'secret', config: { hosts: ['api.example'] },
      sharing: { projects: ['pr_ops'] }, storage: 'anthropic_vault', provider_id: provider, secret_name: 'DRAFT_KEY' });
    expect(created.status).toBe(200);
    const id = created.json.id as string;
    const projectAdmin = { org_role: 'member', project_roles: { pr_ops: 'admin' }, session_hash: 'browser-session' } as const;
    const path = `/internal/credential-metadata/${id}`;
    const patch = (body: Record<string, unknown>) => h.call('POST', path, body, TOKENS.api, projectAdmin);
    expect((await patch({ config: { hosts: [] } })).json.error.code).toBe('credential.anthropic_unrestricted_ack_required');
    expect((await patch({ config: { hosts: [] }, unrestricted_ack: true })).status).toBe(200);
    expect((await patch({ name: 'renamed draft' })).json.error.code).toBe('credential.anthropic_unrestricted_ack_required');
    // A draft from before the approval migration cannot write a real value.
    await admin().query('UPDATE credentials SET anthropic_unrestricted_project = NULL WHERE id = $1', [id]);
    const refused = await seal(id, 'value', SECRET, 0, projectAdmin);
    expect(refused.status).toBe(403);
    expect(refused.json.error.code).toBe('credential.anthropic_unrestricted_ack_required');
    expect(ma.vaultCredentials.size).toBe(0);
  });

  it('env_secret_maps_to_environment_variable_header_only', async () => {
    const provider = await claudeProvider();
    const secret = await create({ name: 'datadog', type: 'secret', config: { hosts: ['api.datadoghq.com', 'app.datadoghq.com'] },
      sharing: { projects: ['pr_ops'] }, storage: 'anthropic_vault', provider_id: provider, secret_name: 'DD_API_KEY' });
    expect(secret.status).toBe(200);
    const sealed = await seal(secret.json.id, 'value', SECRET);
    expect(sealed.status).toBe(200);
    expect(sealed.json.tools_status).toBeUndefined();
    expect(vaultCredential((await stored(secret.json.id)).anthropic_credential_id)!.auth).toEqual({
      type: 'environment_variable', secret_name: 'DD_API_KEY', secret_value: SECRET,
      networking: { type: 'limited', allowed_hosts: ['api.datadoghq.com', 'app.datadoghq.com'] },
      injection_location: { header: true, body: false },
    });
    // Hosts are fixed once written.
    const widened = await h.call('POST', `/internal/credential-metadata/${secret.json.id}`,
      { config: { hosts: ['api.datadoghq.com', 'evil.example'] } });
    expect(widened.status).toBe(409);
    expect(widened.json.error.code).toBe('credential.anthropic_vault_immutable');

    // An api-key can opt into body substitution.
    const apiKey = await create({ name: 'stripe', type: 'api-key',
      config: { hosts: ['api.stripe.com'], header_name: 'authorization', header_format: 'Bearer {}' },
      sharing: { projects: ['pr_ops'] }, storage: 'anthropic_vault', provider_id: provider, secret_name: 'STRIPE_KEY',
      inject_body: true });
    expect(apiKey.status).toBe(200);
    expect((await seal(apiKey.json.id, 'key', SECRET)).status).toBe(200);
    expect(vaultCredential((await stored(apiKey.json.id)).anthropic_credential_id)!.auth).toMatchObject({
      type: 'environment_variable', secret_name: 'STRIPE_KEY', injection_location: { header: true, body: true } });

    // An environment variable needs its name, hosts without ports, and the type must map to a vault credential.
    for (const body of [
      { name: 'nameless', type: 'secret', config: { hosts: ['api.example.com'] } },
      { name: 'ported', type: 'secret', config: { hosts: ['api.example.com:8443'] }, secret_name: 'X' },
      { name: 'model', type: 'model-provider', config: { provider: 'anthropic', endpoint: 'https://api.anthropic.com' } },
      { name: 'bad_name', type: 'secret', config: { hosts: ['api.example.com'] }, secret_name: 'not a name' },
      { name: 'bad_vault', type: 'secret', config: { hosts: ['api.example.com'] }, secret_name: 'X', vault_name: 'Not A Name' },
    ]) {
      const refused = await create({ ...body, sharing: { projects: ['pr_ops'] }, storage: 'anthropic_vault', provider_id: provider });
      expect(refused.status, body.name).toBe(400);
    }
    // A Runbook-stored credential takes no Anthropic options, and the provider must be an Anthropic one.
    expect((await create({ name: 'plain', type: 'secret', config: { hosts: ['api.example.com'] }, secret_name: 'X' })).status)
      .toBe(400);
    await admin().query(`INSERT INTO providers(id,name,type,auth,sharing) VALUES ('prov_openai','openai','openai','stored','{}')`);
    expect((await bearer('wrong_provider', 'prov_openai')).status).toBe(422);
  });

  it('named_vaults_per_project_and_a_full_vault_refuses', async () => {
    const provider = await claudeProvider();
    for (let i = 0; i < 20; i++) {
      const { json: { id } } = await bearer(`ops_${i}`, provider);
      expect((await seal(id, 'token', `${SECRET}-${i}`)).status).toBe(200);
    }
    // No rollover: the 21st is refused with a clear reason, and nothing is written.
    const extra = await bearer('ops_extra', provider);
    const full = await seal(extra.json.id, 'token', SECRET);
    expect(full.status).toBe(409);
    expect(full.json.error.code).toBe('anthropic.vault_full');
    expect((await stored(extra.json.id)).status).toBe('needs_secret');

    // An owner adds a named vault; credentials choose it by name.
    const marketing = await newVault(provider, 'marketing-prod');
    expect(marketing.status).toBe(201);
    expect(ma.vaults.get(marketing.json.id)).toMatchObject({ display_name: 'runbook-pr_ops-marketing-prod' });
    expect((await newVault(provider, 'marketing-prod')).json.error.code).toBe('anthropic.vault_name_taken');
    const placed = await bearer('campaigns', provider, ['pr_ops'], { vault_name: 'marketing-prod' });
    expect(placed.status).toBe(200);
    expect((await seal(placed.json.id, 'token', SECRET)).status).toBe(200);
    expect((await stored(placed.json.id)).anthropic_vault_id).toBe(marketing.json.id);
    // A name the project doesn't have is refused at create.
    const missing = await bearer('nowhere', provider, ['pr_ops'], { vault_name: 'nope' });
    expect(missing.status).toBe(422);
    expect(missing.json.error.code).toBe('anthropic.vault_not_found');
    // Another project's `default` is its own vault.
    const other = await bearer('billing', provider, ['pr_billing']);
    expect((await seal(other.json.id, 'token', SECRET)).status).toBe(200);
    const { rows: vaults } = await admin().query(
      `SELECT project_id, name, credential_count FROM anthropic_vaults WHERE kind = 'owned' ORDER BY created_at_ms, id`);
    expect(vaults).toEqual([
      { project_id: 'pr_ops', name: 'default', credential_count: 20 },
      { project_id: 'pr_ops', name: 'marketing-prod', credential_count: 1 },
      { project_id: 'pr_billing', name: 'default', credential_count: 1 },
    ]);

    // A vault credential belongs to exactly one project.
    for (const projects of [['pr_ops', 'pr_billing'], 'all', 'none']) {
      const refused = await bearer(`shared_${String(projects).length}`, provider, projects);
      expect(refused.status).toBe(422);
      expect(refused.json.error.code).toBe('credential.anthropic_vault_sharing');
    }
    const moved = await h.call('POST', `/internal/credential-metadata/${other.json.id}`, { sharing: { projects: ['pr_ops'] } });
    expect(moved.json.error.code).toBe('credential.anthropic_vault_immutable');

    // Rename: the name and the Anthropic display name change; `default` keeps its name.
    expect((await h.call('POST', `/internal/anthropic/vaults/${marketing.json.id}/update`, { name: 'marketing' })).status).toBe(204);
    expect(ma.vaults.get(marketing.json.id)).toMatchObject({ display_name: 'runbook-pr_ops-marketing' });
    const defaultId = (await stored(other.json.id)).anthropic_vault_id;
    expect((await h.call('POST', `/internal/anthropic/vaults/${defaultId}/update`, { name: 'renamed' })).json.error.code)
      .toBe('anthropic.vault_default');
    // Archive: refused while it holds credentials, then archived at Anthropic once empty.
    expect((await h.call('POST', `/internal/anthropic/vaults/${marketing.json.id}/remove`)).json.error.code)
      .toBe('anthropic.vault_not_empty');
    expect((await h.call('POST', '/internal/revoke', { credential_id: placed.json.id, destroy: false })).status).toBe(204);
    expect((await h.call('POST', `/internal/anthropic/vaults/${marketing.json.id}/remove`)).status).toBe(204);
    expect(ma.vaults.get(marketing.json.id)!.archived_at).not.toBeNull();
    expect((await audits(marketing.json.id)).map((e) => e.action))
      .toEqual(['anthropic.vault_created', 'anthropic.vault_updated', 'anthropic.vault_archived']);
  });

  it('duplicate_keys_in_one_vault_are_refused', async () => {
    const provider = await claudeProvider();
    const first = await bearer('linear', provider);
    expect((await seal(first.json.id, 'token', SECRET)).status).toBe(200);
    // The same MCP URL (normalized) in the same vault: refused at create.
    const again = await create({ name: 'linear_again', type: 'mcp-bearer', config: { url: 'https://MCP.example/linear/' },
      sharing: { projects: ['pr_ops'] }, storage: 'anthropic_vault', provider_id: provider });
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe('credential.anthropic_vault_duplicate');
    // A second draft with a key already in the vault (even unwritten) is refused at create too.
    const env = (name: string, secretName: string) => create({ name, type: 'secret', config: { hosts: ['api.example.com'] },
      sharing: { projects: ['pr_ops'] }, storage: 'anthropic_vault', provider_id: provider, secret_name: secretName });
    const a = await env('env_a', 'SAME_NAME');
    expect(a.status).toBe(200);
    expect((await env('env_dup', 'SAME_NAME')).json.error.code).toBe('credential.anthropic_vault_duplicate');
    // And at write, should two creates race past that check (simulated here by writing the clash into the row).
    const b = await env('env_b', 'OTHER_NAME');
    await admin().query(`UPDATE credentials SET anthropic_secret_name = 'SAME_NAME' WHERE id = $1`, [b.json.id]);
    expect((await seal(a.json.id, 'value', SECRET)).status).toBe(200);
    const clash = await seal(b.json.id, 'value', SECRET);
    expect(clash.status).toBe(409);
    expect(clash.json.error.code).toBe('credential.anthropic_vault_duplicate');
    // Another vault may hold the same key.
    expect((await newVault(provider, 'second')).status).toBe(201);
    const elsewhere = await create({ name: 'linear_second', type: 'mcp-bearer', config: { url: 'https://mcp.example/linear' },
      sharing: { projects: ['pr_ops'] }, storage: 'anthropic_vault', provider_id: provider, vault_name: 'second' });
    expect(elsewhere.status).toBe(200);
    // The listing carries every vault's keys, so a runbook selecting two vaults can be checked for a clash.
    const listed = await h.call('GET', `/internal/anthropic/vaults?provider_id=${provider}`);
    const defaultVault = listed.json.items.find((v: Json) => v.name === 'default');
    expect(defaultVault.keys).toEqual(expect.arrayContaining([{ type: 'mcp_server_url', value: 'https://mcp.example/linear' },
      { type: 'secret_name', value: 'SAME_NAME' }]));
  });

  it('a_lost_create_response_is_adopted_not_repeated', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    // Anthropic creates the credential but the answer never arrives.
    ma.dropResponseAfterHandling('POST', /^\/v1\/vaults\/[^/]+\/credentials$/);
    const sealed = await seal(id, 'token', SECRET);
    expect(sealed.status).toBe(200);
    const row = await stored(id);
    // Exactly one live credential, ours (found by its Runbook metadata), adopted and recorded; no blind retry.
    const live = activeIn(row.anthropic_vault_id);
    expect(live.map((c) => c.id)).toEqual([row.anthropic_credential_id]);
    expect(live[0]).toMatchObject({ metadata: { runbook_credential_id: id }, auth: { token: SECRET } });
    expect(ma.requests.filter((r) => r.method === 'POST' && /\/credentials$/.test(r.path))).toHaveLength(1);
    expect(row.status).toBe('active');

    // A refusal is logged with its status and request ID, never its body, and the write fails without a trace.
    const { json: { id: refusedId } } = await bearer('refused', provider);
    ma.failNext(/\/credentials$/, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'MARKER-BODY-TEXT' },
      request_id: 'req_marker' });
    const refused = await seal(refusedId, 'token', SECRET);
    expect(refused.status).toBe(502);
    expect(refused.json.error.code).toBe('anthropic.vault_unavailable');
    expect(refused.text).not.toContain('MARKER-BODY-TEXT');
    expect(h.logs.text()).not.toContain('MARKER-BODY-TEXT');
    expect(h.logs.text()).toContain('"status":400');
    expect((await stored(refusedId)).status).toBe('needs_secret');
  });

  it('vault_sdk_client_never_logs_or_traces', async () => {
    // The environment asks for debug logs and traced content: the vault process's client ignores both.
    vi.stubEnv('ANTHROPIC_LOG', 'debug');
    vi.stubEnv('ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE', 'content');
    const spies = (['log', 'debug', 'info', 'warn', 'error'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined));
    const client = vaultSdkClient({ kind: 'api-key', apiKey: KEY, endpoint: await ma.start() });
    expect(client.logLevel).toBe('off');
    expect((client as unknown as { _tracer?: unknown })._tracer).toBeUndefined();
    expect(client.maxRetries).toBe(0);
    // Under runner-api's 27 s relay timeout.
    expect(client.timeout).toBe(VAULT_SDK_TIMEOUT_MS);
    expect(VAULT_SDK_TIMEOUT_MS).toBeLessThan(27_000);
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    expect((await seal(id, 'token', SECRET)).status).toBe(200);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(ma.requests.filter((r) => r.path.startsWith('/v1/vaults')).every((r) => !r.headers.traceparent)).toBe(true);
  });

  it('link_lists_metadata_only_and_unlink_never_deletes', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    expect((await seal(id, 'token', SECRET)).status).toBe(200);
    const owned = (await stored(id)).anthropic_vault_id as string;

    // A vault made in the Claude Console, with an MCP and an environment variable credential.
    const headers = { 'x-api-key': KEY, 'anthropic-beta': 'managed-agents-2026-04-01', 'content-type': 'application/json' };
    const console = await fetch(`${await ma.start()}/v1/vaults`, { method: 'POST', headers,
      body: JSON.stringify({ display_name: 'Console vault' }) }).then((r) => r.json()) as { id: string };
    for (const auth of [
      { type: 'static_bearer', mcp_server_url: 'https://mcp.notion.com/mcp', token: SECRET },
      { type: 'environment_variable', secret_name: 'GH_TOKEN', secret_value: SECRET, networking: { type: 'unrestricted' } },
    ]) {
      await fetch(`${await ma.start()}/v1/vaults/${console.id}/credentials`, { method: 'POST', headers,
        body: JSON.stringify({ display_name: `console ${auth.type}`, auth }) });
    }

    const listed = await h.call('GET', `/internal/anthropic/vaults?provider_id=${provider}`);
    expect(listed.status).toBe(200);
    expect(listed.text).not.toContain(SECRET);
    expect(listed.json.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: owned, kind: 'owned', name: 'default', linked: true, project_id: 'pr_ops', credential_count: 1,
        keys: [{ type: 'mcp_server_url', value: 'https://mcp.example/linear' }] }),
      expect.objectContaining({ id: console.id, kind: 'linkable', linked: false, display_name: 'Console vault', credential_count: 2,
        credentials: expect.arrayContaining([
          expect.objectContaining({ type: 'static_bearer', mcp_server_url: 'https://mcp.notion.com/mcp' }),
          expect.objectContaining({ type: 'environment_variable', secret_name: 'GH_TOKEN' })]) }),
    ]));

    const link = (body: Record<string, unknown>, assertion: false | Record<string, unknown> = OWNER) =>
      h.call('POST', '/internal/anthropic/vaults/link', { provider_id: provider, vault_id: console.id, name: 'notion',
        projects: ['pr_ops'], ...body }, TOKENS.api, assertion);
    expect((await link({}, false)).status).toBe(401);
    // An org owner links a vault and chooses the projects that may use it; an admin can't.
    expect((await link({}, {})).status).toBe(403);
    expect((await link({ projects: [] })).status).toBe(400);
    expect((await link({ vault_id: 'vlt_missing' })).status).toBe(404);
    // Owned vaults are already Runbook's; a project's own vault name can't be reused.
    expect((await link({ vault_id: owned })).status).toBe(409);
    // `default` is reserved for each project's own vault.
    expect((await link({ name: 'default' })).status).toBe(400);
    const linked = await link({});
    expect(linked.status).toBe(200);
    expect(linked.json).toMatchObject({ id: console.id, kind: 'linked', name: 'notion', projects: ['pr_ops'], credential_count: 2 });
    const { rows: [row] } = await admin().query('SELECT kind, name, projects, credentials FROM anthropic_vaults WHERE id = $1',
      [console.id]);
    expect(row).toMatchObject({ kind: 'linked', name: 'notion', projects: ['pr_ops'] });
    expect(JSON.stringify(row.credentials)).not.toContain(SECRET);
    // Resharing is an owner's call too.
    expect((await h.call('POST', `/internal/anthropic/vaults/${console.id}/update`, { projects: ['pr_ops', 'pr_billing'] }))
      .status).toBe(403);
    expect((await h.call('POST', `/internal/anthropic/vaults/${console.id}/update`, { projects: ['pr_ops', 'pr_billing'] },
      TOKENS.api, OWNER)).status).toBe(204);
    // So is renaming it (the page offers it to owners only): an admin is refused and nothing changes.
    expect((await h.call('POST', `/internal/anthropic/vaults/${console.id}/update`, { name: 'notion-docs' })).status).toBe(403);
    expect((await admin().query('SELECT name FROM anthropic_vaults WHERE id = $1', [console.id])).rows[0].name).toBe('notion');

    // Unlink forgets the vault here and never edits, archives or deletes it at Anthropic.
    const before = ma.requests.length;
    expect((await h.call('POST', `/internal/anthropic/vaults/${console.id}/remove`, undefined, TOKENS.api, OWNER)).status).toBe(204);
    expect(ma.requests.slice(before).filter((r) => r.method !== 'GET')).toEqual([]);
    expect(ma.vaults.get(console.id)!.archived_at).toBeNull();
    expect(activeIn(console.id)).toHaveLength(2);
    const { rows: [gone] } = await admin().query('SELECT archived_at_ms FROM anthropic_vaults WHERE id = $1', [console.id]);
    expect(gone.archived_at_ms).not.toBeNull();
    expect((await audits(console.id)).map((e) => e.action))
      .toEqual(['anthropic.vault_linked', 'anthropic.vault_updated', 'anthropic.vault_unlinked']);
  });

  it('native_agent_cannot_use_anthropic_vault_items', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    expect((await seal(id, 'token', SECRET)).status).toBe(200);
    // Even named on a native agent's version with mcp delivery (as a compromised runner-api could write it),
    // nothing is released: Anthropic holds the only copy, and the vault refuses the release before asking the core.
    await admin().query(`UPDATE credentials SET groups = $2, delivery = '["mcp"]' WHERE id = $1`,
      [id, JSON.stringify([GROUP, ANTHROPIC_GROUP])]);
    await admin().query(`INSERT INTO agents (id, project_id, group_id, name, status, current_version_id)
      VALUES ('ag_native', 'pr_ops', $1, 'native', 'active', 'av_native')`, [GROUP]);
    await admin().query(`INSERT INTO agent_versions (id, agent_id, version, config, ceiling, created_by)
      VALUES ('av_native', 'ag_native', 1, $1, '{}', 'us_admin')`,
    [JSON.stringify({ profiles: [], credentials: [{ credential_id: id, delivery: 'mcp' }] })]);
    const lease = core.lease('sr_native', { runner_id: RUNNER, group_id: GROUP, agent_id: 'ag_native', agent_version: 'av_native',
      credentials: [id] });
    const cap = await h.call('POST', '/internal/capability',
      { step_run_id: 'sr_native', claim_id: lease.claim_id, generation: lease.generation, runner_id: RUNNER }, TOKENS.worker);
    expect(cap.status).toBe(200);
    const refused = await h.call('POST', '/internal/release',
      { capability: cap.json.capability, credential_id: id, delivery: 'mcp' }, TOKENS.worker);
    expect(refused.status).toBe(403);
    expect(refused.json.error.code).toBe('release.anthropic_vault');
    expect(core.grantRequests('credential')).toHaveLength(0);
    expect(gateway.pushes.filter((push) => !push.step_run_id.startsWith('test:'))).toHaveLength(0);
  });

  it('google_cloud_provider_uses_adc_for_vault_writes', async () => {
    const google = new FakeManagedAgents({ platform: 'google-cloud', project: 'gcp-proj', workspace: 'wrkspc_vault' });
    const base = await google.start();
    try {
      h.vault.anthropicVaults.platform.googleBaseURL =
        `${base}/v1/projects/gcp-proj/locations/global/workspaces/wrkspc_vault/invoke`;
      await admin().query(`INSERT INTO providers(id,name,type,auth,project_id,workspace_id,sharing)
        VALUES ('prov_gcp','claude-gcp','anthropic-google-cloud','attached','gcp-proj','wrkspc_vault','{"projects":"all"}')`);
      const { json: { id } } = await bearer('linear', 'prov_gcp');
      expect((await seal(id, 'token', SECRET)).status).toBe(200);
      const row = await stored(id);
      const remote = [...google.vaultCredentials.values()].find((c) => c.id === row.anthropic_credential_id);
      expect(remote).toMatchObject({ auth: { type: 'static_bearer', token: SECRET } });
      // The Google identity, never an API key or a workspace header.
      expect(googleTokens).toBeGreaterThan(0);
      const calls = google.requests.filter((r) => r.path.includes('/vaults'));
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        expect(call.headers.authorization).toBe('[redacted]');
        expect(call.headers['x-api-key']).toBeUndefined();
        expect(call.headers['anthropic-workspace-id']).toBeUndefined();
      }
      expect(ma.requests.filter((r) => r.path.startsWith('/v1/vaults'))).toHaveLength(0);
    } finally {
      await google.stop();
    }
  });

  // Fix round 2 (N2-N8): no write path may leave a live secret or vault at Anthropic that Runbook doesn't track.
  const headers = { 'x-api-key': KEY, 'anthropic-beta': 'managed-agents-2026-04-01', 'content-type': 'application/json' };
  const remoteCredential = async (vaultId: string, body: Record<string, unknown>) =>
    fetch(`${await ma.start()}/v1/vaults/${vaultId}/credentials`, { method: 'POST', headers, body: JSON.stringify(body) })
      .then((r) => r.json()) as Promise<{ id: string }>;
  const ownedRows = async () => (await admin().query(
    `SELECT id, name, project_id FROM anthropic_vaults WHERE kind = 'owned' ORDER BY created_at_ms, id`)).rows;

  it('a_lost_vault_create_is_adopted', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    // Anthropic makes the `default` vault but the answer is lost: it is found by its Runbook metadata, not made twice.
    ma.dropResponseAfterHandling('POST', /^\/v1\/vaults$/);
    expect((await seal(id, 'token', SECRET)).status).toBe(200);
    expect(ma.vaults.size).toBe(1);
    const [vault] = [...ma.vaults.values()];
    expect(vault!.metadata).toMatchObject({ runbook_org_id: ORG, runbook_provider_id: provider, runbook_project_id: 'pr_ops',
      runbook_vault_name: 'default' });
    expect(await ownedRows()).toEqual([{ id: vault!.id, name: 'default', project_id: 'pr_ops' }]);
    expect((await stored(id)).anthropic_vault_id).toBe(vault!.id);
  });

  it('a_failed_first_write_keeps_the_vault_and_a_retry_reuses_it', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    ma.failNext(/\/credentials$/, 400);
    expect((await seal(id, 'token', SECRET)).status).toBe(502);
    // The vault Anthropic made is recorded although the write failed.
    const vaults = await ownedRows();
    expect(vaults).toHaveLength(1);
    expect(ma.vaults.size).toBe(1);
    expect((await stored(id)).status).toBe('needs_secret');
    // The retry uses it.
    expect((await seal(id, 'token', SECRET)).status).toBe(200);
    expect(ma.vaults.size).toBe(1);
    expect((await stored(id)).anthropic_vault_id).toBe(vaults[0]!.id);
    expect(activeIn(vaults[0]!.id)).toHaveLength(1);
  });

  it('revoke_after_a_failed_write_sweeps_copies', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    // The create lands at Anthropic, its answer is lost, and the lookup fails too: the outcome is unknown.
    ma.dropResponseAfterHandling('POST', /^\/v1\/vaults\/[^/]+\/credentials$/);
    ma.failNext(/\/credentials$/, 503, undefined, 'GET');
    const unknown = await seal(id, 'token', SECRET);
    expect(unknown.status).toBe(502);
    expect(unknown.json.error.message).toMatch(/unknown/i);
    expect(unknown.json.error.message).not.toMatch(/nothing was stored/i);
    const [vault] = await ownedRows();
    expect(activeIn(vault!.id)).toHaveLength(1);
    expect((await stored(id)).anthropic_credential_id).toBeNull();
    // Revoking it sweeps its target vault for copies carrying its Runbook ID.
    expect((await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false })).status).toBe(204);
    expect(activeIn(vault!.id)).toHaveLength(0);
    expect((await audits(id)).map((e) => e.action)).toContain('credential.anthropic_vault_swept');
  });

  it('adoption_needs_a_matching_key_and_archives_other_copies', async () => {
    const provider = await claudeProvider();
    const first = await bearer('first', provider);
    expect((await seal(first.json.id, 'token', SECRET)).status).toBe(200);
    const vaultId = (await stored(first.json.id)).anthropic_vault_id as string;
    const { json: { id } } = await bearer('linear', provider);
    // A stale copy of this credential under another URL (an earlier lost write, before its URL was edited).
    const stale = await remoteCredential(vaultId, { display_name: 'stale', metadata: { runbook_credential_id: id },
      auth: { type: 'static_bearer', mcp_server_url: 'https://mcp.example/old', token: SECRET } });
    ma.dropResponseAfterHandling('POST', /^\/v1\/vaults\/[^/]+\/credentials$/);
    expect((await seal(id, 'token', ROTATED)).status).toBe(200);
    const row = await stored(id);
    expect(row.anthropic_credential_id).not.toBe(stale.id);
    expect(vaultCredential(row.anthropic_credential_id)).toMatchObject({ auth: { mcp_server_url: 'https://mcp.example/linear',
      token: ROTATED } });
    expect(vaultCredential(stale.id)!.archived_at).not.toBeNull();
  });

  it('a_console_archived_credential_is_missing_on_rotation', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    expect((await seal(id, 'token', SECRET)).status).toBe(200);
    const row = await stored(id);
    await fetch(`${await ma.start()}/v1/vaults/${row.anthropic_vault_id}/credentials/${row.anthropic_credential_id}/archive`,
      { method: 'POST', headers, body: '{}' });
    const rotated = await seal(id, 'token', ROTATED, 1);
    expect(rotated.status).toBe(409);
    expect(rotated.json.error.code).toBe('credential.anthropic_vault_missing');
  });

  it('refused_writes_never_reach_discovery_and_discovery_is_bounded', async () => {
    const provider = await claudeProvider();
    gateway.mcpTools.set('https://mcp.example/dup', TOOLS);
    const first = await bearer('dup', provider);
    expect((await seal(first.json.id, 'token', SECRET)).status).toBe(200);
    expect(gateway.discoveries).toHaveLength(1);
    // A clash written into a second draft (a race past the create check): refused before its secret is pushed anywhere.
    const second = await bearer('dup2', provider);
    await admin().query(`UPDATE credentials SET config = '{"url":"https://mcp.example/dup"}' WHERE id = $1`, [second.json.id]);
    const { rows: [firstRow] } = await admin().query('SELECT binding, binding_hash FROM credentials WHERE id = $1', [first.json.id]);
    await admin().query('UPDATE credentials SET binding = $2, binding_hash = $3 WHERE id = $1',
      [second.json.id, firstRow.binding, firstRow.binding_hash]);
    const clash = await seal(second.json.id, 'token', ROTATED);
    expect(clash.json.error.code).toBe('credential.anthropic_vault_duplicate');
    expect(gateway.discoveries).toHaveLength(1);
    // A full vault likewise.
    await admin().query(`UPDATE anthropic_vaults SET credential_count = 20 WHERE id = $1`, [(await stored(first.json.id)).anthropic_vault_id]);
    gateway.mcpTools.set('https://mcp.example/full', TOOLS);
    const full = await bearer('full', provider);
    expect((await seal(full.json.id, 'token', ROTATED)).json.error.code).toBe('anthropic.vault_full');
    expect(gateway.discoveries).toHaveLength(1);
    await admin().query(`UPDATE anthropic_vaults SET credential_count = 1`);
    // A hung MCP server doesn't hold the write past its deadline: the tools are unknown and the write goes on.
    gateway.mcpTools.set('https://mcp.example/slow', TOOLS);
    gateway.discoverDelayMs = 3_000;
    (h.vault.anthropicVaults as unknown as { discoveryTimeoutMs: number }).discoveryTimeoutMs = 200;
    const slow = await bearer('slow', provider);
    const started = Date.now();
    const sealed = await seal(slow.json.id, 'token', SECRET);
    expect(sealed.status).toBe(200);
    expect(sealed.json.tools_status).toBe('unknown');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('default_is_reserved_for_owned_vaults', async () => {
    const provider = await claudeProvider();
    const console = await fetch(`${await ma.start()}/v1/vaults`, { method: 'POST', headers,
      body: JSON.stringify({ display_name: 'Console vault' }) }).then((r) => r.json()) as { id: string };
    const link = (name: string) => h.call('POST', '/internal/anthropic/vaults/link',
      { provider_id: provider, vault_id: console.id, name, projects: ['pr_billing'] }, TOKENS.api, OWNER);
    expect((await link('default')).status).toBe(400);
    expect((await link('ops')).status).toBe(200);
    const renamed = await h.call('POST', `/internal/anthropic/vaults/${console.id}/update`, { name: 'default' }, TOKENS.api, OWNER);
    expect(renamed.status).toBe(400);
  });

  it('vault_names_have_one_rule_everywhere', async () => {
    // A runbook selects vaults by names of 1 to 40 lowercase letters, digits or `-`: the vault process and the database
    // hold every vault to that rule, so no vault exists that a runbook couldn't name.
    const provider = await claudeProvider();
    const long = 'a'.repeat(41);
    expect((await newVault(provider, long)).status).toBe(400);
    expect((await newVault(provider, '-ops')).status).toBe(400);
    const made = await newVault(provider, 'b'.repeat(40));
    expect(made.status).toBe(201);
    expect((await h.call('POST', `/internal/anthropic/vaults/${made.json.id}/update`, { name: long })).status).toBe(400);
    const console = await fetch(`${await ma.start()}/v1/vaults`, { method: 'POST', headers,
      body: JSON.stringify({ display_name: 'Console vault' }) }).then((r) => r.json()) as { id: string };
    expect((await h.call('POST', '/internal/anthropic/vaults/link',
      { provider_id: provider, vault_id: console.id, name: long, projects: ['pr_ops'] }, TOKENS.api, OWNER)).status).toBe(400);
    const named = await bearer('long-vault', provider, ['pr_ops'], { vault_name: long });
    expect(named.status).toBe(400);
    await expect(admin().query(`INSERT INTO anthropic_vaults (id, provider_id, project_id, kind, name, display_name, created_at_ms)
      VALUES ('vlt_long', $1, 'pr_ops', 'owned', $2, 'long', 1)`, [provider, long])).rejects.toMatchObject({ code: '23514' });
  });

  it('vault_changes_take_the_write_lock', async () => {
    const provider = await claudeProvider();
    const made = await newVault(provider, 'spare');
    expect(made.status).toBe(201);
    // A write to this vault holds its lock; archiving (and renaming) it waits for the write.
    const holder = await admin().connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 7419021))', [`${provider}|pr_ops|spare`]);
      let done = false;
      const removal = h.call('POST', `/internal/anthropic/vaults/${made.json.id}/remove`).then((r) => { done = true; return r; });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(done).toBe(false);
      await holder.query('COMMIT');
      expect((await removal).status).toBe(204);
    } finally {
      holder.release();
    }
  });

  // Fix round 3.
  it('a_renamed_vault_is_never_adopted_under_its_old_name', async () => {
    const provider = await claudeProvider();
    const spare = await newVault(provider, 'spare');
    expect((await h.call('POST', `/internal/anthropic/vaults/${spare.json.id}/update`, { name: 'x' })).status).toBe(204);
    // Anthropic's copy of the name follows the rename.
    expect(ma.vaults.get(spare.json.id)!.metadata).toMatchObject({ runbook_vault_name: 'x' });
    const again = await newVault(provider, 'spare');
    expect(again.status).toBe(201);
    expect(again.json.id).not.toBe(spare.json.id);
    expect(await ownedRows()).toEqual([{ id: spare.json.id, name: 'x', project_id: 'pr_ops' },
      { id: again.json.id, name: 'spare', project_id: 'pr_ops' }]);
    // Writes to both work, each to its own vault.
    const inX = await bearer('in_x', provider, ['pr_ops'], { vault_name: 'x' });
    const inSpare = await bearer('in_spare', provider, ['pr_ops'], { vault_name: 'spare' });
    expect((await seal(inX.json.id, 'token', SECRET)).status).toBe(200);
    expect((await seal(inSpare.json.id, 'token', SECRET)).status).toBe(200);
    expect((await stored(inX.json.id)).anthropic_vault_id).toBe(spare.json.id);
    expect((await stored(inSpare.json.id)).anthropic_vault_id).toBe(again.json.id);
  });

  it('a_tracked_vault_is_never_adopted_for_another_name', async () => {
    // Even with Anthropic's metadata out of date (the rename's metadata update lost), a vault Runbook already tracks
    // is never taken for a new name: a new vault is made.
    const provider = await claudeProvider();
    const spare = await newVault(provider, 'spare');
    await admin().query(`UPDATE anthropic_vaults SET name = 'x' WHERE id = $1`, [spare.json.id]);
    const again = await newVault(provider, 'spare');
    expect(again.status).toBe(201);
    expect(again.json.id).not.toBe(spare.json.id);
  });

  it('revoke_never_gets_stuck', async () => {
    const provider = await claudeProvider();
    // Never written, and the provider's key unavailable: there's nothing at Anthropic to archive or sweep.
    const { json: { id: draft } } = await bearer('draft', provider);
    await admin().query(`UPDATE credentials SET status = 'revoked' FROM providers p
      WHERE p.id = $1 AND credentials.id = p.credential_id`, [provider]);
    expect((await h.call('POST', '/internal/revoke', { credential_id: draft, destroy: false })).status).toBe(204);
    expect((await stored(draft)).status).toBe('revoked');
  });

  it('revoke_after_the_vault_was_deleted_in_the_console', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    expect((await seal(id, 'token', SECRET)).status).toBe(200);
    const vaultId = (await stored(id)).anthropic_vault_id as string;
    ma.vaults.delete(vaultId);
    for (const credential of [...ma.vaultCredentials.values()]) if (credential.vault_id === vaultId) ma.vaultCredentials.delete(credential.id);
    expect((await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false })).status).toBe(204);
    expect((await stored(id)).status).toBe('revoked');
  });

  it('anthropic_per_vault_limit_is_vault_full', async () => {
    // Runbook counts 1, but the vault holds 20 at Anthropic (added in the Console): Anthropic's refusal reads as full.
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('first', provider);
    expect((await seal(id, 'token', SECRET)).status).toBe(200);
    const vaultId = (await stored(id)).anthropic_vault_id as string;
    for (let i = 0; i < 19; i++) {
      await remoteCredential(vaultId, { auth: { type: 'static_bearer', mcp_server_url: `https://console.example/${i}`, token: SECRET } });
    }
    const { json: { id: next } } = await bearer('next', provider);
    const full = await seal(next, 'token', SECRET);
    expect(full.status).toBe(409);
    expect(full.json.error.code).toBe('anthropic.vault_full');
    // Found by listing the vault, not by reading Anthropic's message; Runbook's count is corrected from it.
    const { rows: [vault] } = await admin().query('SELECT credential_count FROM anthropic_vaults WHERE id = $1', [vaultId]);
    expect(vault.credential_count).toBe(20);
  });

  // Fix round 4: a write marker makes the sweep of a possibly-written copy mandatory.
  const keyAvailable = async (provider: string, available: boolean) => admin().query(`UPDATE credentials SET status = $2
    FROM providers p WHERE p.id = $1 AND credentials.id = p.credential_id`, [provider, available ? 'active' : 'revoked']);
  const unknownWrite = async (id: string) => {
    ma.dropResponseAfterHandling('POST', /^\/v1\/vaults\/[^/]+\/credentials$/);
    ma.failNext(/\/credentials$/, 503, undefined, 'GET');
    expect((await seal(id, 'token', SECRET)).json.error.code).toBe('anthropic.vault_outcome_unknown');
  };

  it('a_pending_write_must_be_swept_before_revoke', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    await unknownWrite(id);
    const [vault] = await ownedRows();
    expect(activeIn(vault!.id)).toHaveLength(1);
    // The provider's key is unavailable: the copy can't be swept, so the revoke is refused and nothing is revoked.
    await keyAvailable(provider, false);
    const refused = await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false });
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe('credential.anthropic_vault_cleanup_pending');
    expect((await stored(id)).status).not.toBe('revoked');
    expect(activeIn(vault!.id)).toHaveLength(1);
    // With the key back, the revoke sweeps the copy and succeeds.
    await keyAvailable(provider, true);
    expect((await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false })).status).toBe(204);
    expect(activeIn(vault!.id)).toHaveLength(0);
    expect((await stored(id)).status).toBe('revoked');
  });

  it('a_pending_write_is_swept_from_its_vault_after_a_rename', async () => {
    const provider = await claudeProvider();
    const spare = await newVault(provider, 'spare');
    const { json: { id } } = await bearer('linear', provider, ['pr_ops'], { vault_name: 'spare' });
    await unknownWrite(id);
    expect(activeIn(spare.json.id)).toHaveLength(1);
    expect((await h.call('POST', `/internal/anthropic/vaults/${spare.json.id}/update`, { name: 'x' })).status).toBe(204);
    expect((await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false })).status).toBe(204);
    expect(activeIn(spare.json.id)).toHaveLength(0);
  });

  it('a_clearly_refused_write_needs_no_sweep', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    ma.failNext(/\/credentials$/, 400, undefined, 'POST');
    expect((await seal(id, 'token', SECRET)).status).toBe(502);
    // Anthropic said no: with the key unavailable the revoke still goes through (the sweep is best effort).
    await keyAvailable(provider, false);
    expect((await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false })).status).toBe(204);
  });

  it('a_vault_lost_to_the_name_index_is_archived', async () => {
    // Two creates of one name race past the lock (simulated: the row appears while Anthropic makes the vault): the loser
    // archives the empty vault it made and answers 409.
    const provider = await claudeProvider();
    h.vault.anthropicVaults.platform.fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (init?.method === 'POST' && new URL(String(input)).pathname === '/v1/vaults') {
        await admin().query(`INSERT INTO anthropic_vaults (id, provider_id, project_id, kind, name, display_name, created_at_ms)
          VALUES ('vlt_racer', $1, 'pr_ops', 'owned', 'spare', 'runbook-pr_ops-spare', 1)`, [provider]);
      }
      return response;
    };
    const lost = await newVault(provider, 'spare');
    expect(lost.status).toBe(409);
    expect(lost.json.error.code).toBe('anthropic.vault_conflict');
    const made = [...ma.vaults.values()].filter((vault) => vault.metadata.runbook_vault_name === 'spare');
    expect(made).toHaveLength(1);
    expect(made[0]!.archived_at).not.toBeNull();
  });

  // Fix round 5: a copy that may have landed always keeps its marker pending, and every pending vault is swept.
  const markers = async (id: string) => (await admin().query(
    'SELECT vault_id, state FROM anthropic_credential_writes WHERE credential_id = $1 ORDER BY updated_at_ms, vault_id', [id])).rows;
  const ours = (vaultId: string, id: string) => activeIn(vaultId).filter((c) => c.metadata.runbook_credential_id === id);

  it('a_failed_adoption_update_keeps_the_marker_pending', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    // The create lands, its answer is lost, ours is found, and the adopting update fails.
    ma.dropResponseAfterHandling('POST', /^\/v1\/vaults\/[^/]+\/credentials$/);
    ma.failNext(/\/credentials\/vcrd_[^/]+$/, 500, undefined, 'POST');
    const sealed = await seal(id, 'token', SECRET);
    expect(sealed.status).toBe(502);
    expect(sealed.json.error.code).toBe('anthropic.vault_outcome_unknown');
    const [vault] = await ownedRows();
    expect(await markers(id)).toEqual([{ vault_id: vault!.id, state: 'pending' }]);
    expect(ours(vault!.id, id)).toHaveLength(1);
    expect((await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false })).status).toBe(204);
    expect(ours(vault!.id, id)).toHaveLength(0);
  });

  it('a_failed_archive_of_other_copies_keeps_the_marker_pending', async () => {
    const provider = await claudeProvider();
    const first = await bearer('first', provider);
    expect((await seal(first.json.id, 'token', SECRET)).status).toBe(200);
    const vaultId = (await stored(first.json.id)).anthropic_vault_id as string;
    const { json: { id } } = await bearer('linear', provider);
    const stale = await remoteCredential(vaultId, { metadata: { runbook_credential_id: id },
      auth: { type: 'static_bearer', mcp_server_url: 'https://mcp.example/old', token: SECRET } });
    ma.dropResponseAfterHandling('POST', /^\/v1\/vaults\/[^/]+\/credentials$/);
    ma.failNext(new RegExp(`/credentials/${stale.id}/archive$`), 500);
    const sealed = await seal(id, 'token', SECRET);
    expect(sealed.json.error.code).toBe('anthropic.vault_outcome_unknown');
    expect(await markers(id)).toEqual([{ vault_id: vaultId, state: 'pending' }]);
    expect(ours(vaultId, id)).toHaveLength(2);
    expect((await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false })).status).toBe(204);
    expect(ours(vaultId, id)).toHaveLength(0);
  });

  // A pending write freezes the project (as a recorded write does), so a retargeted write can't be made through the
  // routes any more; these two tests make the state directly to keep the per-vault markers covered.
  const moveProject = (id: string, project: string) =>
    admin().query('UPDATE credentials SET sharing = $2 WHERE id = $1', [id, JSON.stringify({ projects: [project] })]);

  it('a_pending_write_freezes_project_url_and_hosts', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    await unknownWrite(id);
    expect((await stored(id)).anthropic_credential_id).toBeNull();
    // A copy may be in the project's vault under this URL: moving it elsewhere would leave that copy behind.
    for (const change of [{ sharing: { projects: ['pr_billing'] } }, { config: { url: 'https://mcp.example/other' } }]) {
      const refused = await h.call('POST', `/internal/credential-metadata/${id}`, change);
      expect(refused.status, JSON.stringify(change)).toBe(409);
      expect(refused.json.error.code).toBe('credential.anthropic_vault_write_pending');
    }
    // Its name may still change.
    expect((await h.call('POST', `/internal/credential-metadata/${id}`, { name: 'linear-renamed' })).status).toBe(200);
    // An environment variable's hosts are frozen the same way.
    const { json: { id: env } } = await create({ name: 'env', type: 'secret', config: { hosts: ['api.example.com'] },
      sharing: { projects: ['pr_ops'] }, storage: 'anthropic_vault', provider_id: provider, secret_name: 'EXAMPLE_TOKEN' });
    await admin().query(`INSERT INTO anthropic_credential_writes (credential_id, vault_id, state, updated_at_ms)
      VALUES ($1, 'vlt_somewhere', 'pending', 1)`, [env]);
    const widened = await h.call('POST', `/internal/credential-metadata/${env}`, { config: { hosts: ['api.example.com', 'b.example.com'] } });
    expect(widened.status).toBe(409);
    expect(widened.json.error.code).toBe('credential.anthropic_vault_write_pending');
    // Once the possible copy is swept (no pending marker), the fields are editable again.
    await admin().query(`UPDATE anthropic_credential_writes SET state = 'none' WHERE credential_id = $1`, [env]);
    expect((await h.call('POST', `/internal/credential-metadata/${env}`, { config: { hosts: ['api.example.com', 'b.example.com'] } }))
      .status).toBe(200);
  });

  it('a_retargeted_write_keeps_the_earlier_pending_vault', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    await unknownWrite(id);
    const [vaultA] = await ownedRows();
    // Nothing was recorded: the next write targets the new project's vault.
    await moveProject(id, 'pr_billing');
    expect((await seal(id, 'token', SECRET)).status).toBe(200);
    const vaultB = (await stored(id)).anthropic_vault_id as string;
    expect(vaultB).not.toBe(vaultA!.id);
    expect(await markers(id)).toEqual(expect.arrayContaining([{ vault_id: vaultA!.id, state: 'pending' },
      { vault_id: vaultB, state: 'written' }]));
    expect(ours(vaultA!.id, id)).toHaveLength(1);
    // The revoke archives the recorded copy in B and sweeps the possible one in A.
    expect((await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false })).status).toBe(204);
    expect(ours(vaultA!.id, id)).toHaveLength(0);
    expect(ours(vaultB, id)).toHaveLength(0);
  });

  it('every_pending_vault_must_be_swept', async () => {
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    await unknownWrite(id);
    const [vaultA] = await ownedRows();
    await moveProject(id, 'pr_billing');
    await unknownWrite(id);
    expect((await markers(id)).map((m: Json) => m.state)).toEqual(['pending', 'pending']);
    // A's sweep fails: the revoke is refused even though B's could succeed.
    ma.failNext(new RegExp(`/vaults/${vaultA!.id}/credentials$`), 503, undefined, 'GET');
    const refused = await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false });
    expect(refused.json.error.code).toBe('credential.anthropic_vault_cleanup_pending');
    expect((await stored(id)).status).not.toBe('revoked');
    expect((await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false })).status).toBe(204);
    for (const vault of await ownedRows()) expect(ours(vault.id, id)).toHaveLength(0);
  });

  it('a_lost_create_with_nothing_found_stays_pending', async () => {
    // The create's answer is a 503 and the listing shows nothing of ours: Anthropic may still be making it, so the outcome
    // is unknown and the marker stays pending; a later revoke sweeps the vault and succeeds.
    const provider = await claudeProvider();
    const { json: { id } } = await bearer('linear', provider);
    ma.failNext(/\/credentials$/, 503, undefined, 'POST');
    const sealed = await seal(id, 'token', SECRET);
    expect(sealed.status).toBe(502);
    expect(sealed.json.error.code).toBe('anthropic.vault_outcome_unknown');
    const [vault] = await ownedRows();
    expect(await markers(id)).toEqual([{ vault_id: vault!.id, state: 'pending' }]);
    expect((await h.call('POST', '/internal/revoke', { credential_id: id, destroy: false })).status).toBe(204);
    expect(await markers(id)).toEqual([{ vault_id: vault!.id, state: 'none' }]);
    expect((await stored(id)).status).toBe('revoked');
  });
});
