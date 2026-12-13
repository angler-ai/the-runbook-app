import { hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { GROUP, startHarness } from './helpers.ts';
import { bindingHash } from '@runbook/runner-shared/binding';
import { captureLogs, createLogger } from '@runbook/runner-shared/log';
import { ReleaseService, type ReleaseDeps } from '../src/releases.ts';
import { expect, test, vi } from 'vitest';
import type { AuthClient } from 'google-auth-library';
import { GoogleIdentity, googleTargets } from '../src/google-identity.ts';
import { credentialBinding } from '../src/types/index.ts';

const account = 'query-reader@billing-project.iam.gserviceaccount.com';
const scope = 'https://www.googleapis.com/auth/bigquery.readonly';
const config = {
  service_account: account, mode: 'access_token', hosts: ['bigquery.googleapis.com'], scopes: [scope],
  request_policy: { version: 1, max_requests: 2, routes: [{ id: 'get', method: 'GET', path: '/jobs', effect: 'read' }] },
};
const claims = { project_id: 'project', group_id: 'native' };
const now = new Date('2026-12-04T12:00:00Z');

test('mints only for the exact service account, scope set, host, project and group', async () => {
  const calls: unknown[] = [];
  const identity = new GoogleIdentity(googleTargets(JSON.stringify([{ ...claims, service_account: account, mode: config.mode,
    host: 'bigquery.googleapis.com', scopes: config.scopes }])), {
    now: () => now,
    auth: { getClient: async () => ({ request: async (params: unknown) => {
      calls.push(params);
      return { data: { accessToken: 'test-token', expireTime: '2026-12-04T12:10:00Z' } };
    } } as unknown as AuthClient) },
  });
  const expires = now.getTime() + 60_000;
  const mint = (change: object, who = claims) => identity.mint(who,
    credentialBinding('google-identity', { ...config, ...change }, 'all'), 'proxy', expires);
  await expect(mint({})).resolves.toEqual({ token: 'test-token', expiresAt: expires });
  for (const change of [
    { service_account: 'other-reader@billing-project.iam.gserviceaccount.com' },
    { hosts: ['storage.googleapis.com'] }, { scopes: [scope, 'https://www.googleapis.com/auth/cloud-platform'] },
  ]) await expect(mint(change)).rejects.toMatchObject({ status: 403 });
  await expect(mint({}, { ...claims, group_id: 'other' })).rejects.toMatchObject({ status: 403 });
  await expect(mint({}, { ...claims, project_id: 'other' })).rejects.toMatchObject({ status: 403 });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${account}:generateAccessToken`,
    data: { scope: [scope], lifetime: '600s' }, retry: false, maxRedirects: 0 });
});

test('binds MCP ID tokens separately from Vertex and from access token targets', async () => {
  const audience = 'https://evidence.example/';
  const url = 'https://evidence.example/mcp';
  const token = `header.${Buffer.from(JSON.stringify({ aud: audience, exp: now.getTime() / 1000 + 3600 })).toString('base64url')}.signature`;
  const identity = new GoogleIdentity(googleTargets(JSON.stringify([{ ...claims, service_account: account,
    mode: 'id_token', audience, url }])), {
    now: () => now,
    auth: { getClient: async () => ({ request: async ({ data }: { data: unknown }) => {
      expect(data).toEqual({ audience, includeEmail: true });
      return { data: { token } };
    } } as unknown as AuthClient) },
  });
  const binding = credentialBinding('google-identity', { mode: 'id_token', service_account: account, audience, url }, 'all');
  const expires = now.getTime() + 60_000;
  await expect(identity.mint(claims, binding, 'mcp', expires)).resolves.toEqual({ token, expiresAt: expires });
  await expect(identity.mint(claims, { ...binding, audience: 'other' }, 'mcp', expires)).rejects.toMatchObject({ status: 403 });
  await expect(identity.mint(claims, { ...binding, url: 'https://evidence.example/other' }, 'mcp', expires)).rejects.toMatchObject({ status: 403 });
  await expect(identity.mint(claims, binding, 'model', expires)).rejects.toMatchObject({ status: 403 });
  await expect(identity.mint(claims, { ...binding, type: 'vertex' }, 'mcp', expires)).rejects.toMatchObject({ status: 403 });
});


test.skipIf(!hasTestDatabase)('admin metadata creates an active secretless connection with one allowed delivery', async () => {
  const h = await startHarness();
  try {
    const response = await h.call('POST', '/internal/credential-metadata', {
      name: 'measurement-query', type: 'google-identity', groups: [GROUP], label: 'read',
      sharing: { projects: ['project'] }, config,
    });
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({ type: 'google-identity', status: 'active', delivery: ['proxy'], secret_meta: {} });
    expect(response.json.binding_hash).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const updated = await h.call('POST', `/internal/credential-metadata/${response.json.id}`, {
      config: { mode: 'id_token', service_account: account, audience: 'https://audience.example', url: 'https://evidence.example/mcp' },
    });
    expect(updated.status).toBe(200);
    expect(updated.json).toMatchObject({ status: 'active', delivery: ['mcp'] });
    expect(updated.json.binding_hash).not.toBe(response.json.binding_hash);
  } finally { await h.close(); }
});


test.each(['google_scopes_mismatch', 'fingerprint_mismatch'])('logs and audits %s without exposing it to callers', async (reason) => {
  const binding = credentialBinding('google-identity', config, 'all');
  const credential = { id: 'cr_reader', label: 'read', type: 'google-identity', config, groups: 'all',
    status: 'active', sharing: { projects: 'all' } };
  const pin = { connection_id: credential.id, privilege: 'read', permits_mutation: false,
    fingerprint: reason === 'fingerprint_mismatch' ? '0'.repeat(64) : bindingHash(credential.type, binding).toString('hex') };
  const cap = { ...claims, sub: 'step', runner_id: 'runner', claim_id: 'claim', generation: 1, step_deadline_ms: 1000, exp: 1,
    function: { protocol_version: 1, project_id: claims.project_id, claim_id: 'claim', generation: 1, deadline_ms: 1000,
      purpose: { kind: 'published' }, execution: { group_id: claims.group_id, connections: { reader: pin } } } };
  const google = new GoogleIdentity(googleTargets(JSON.stringify([{ ...claims, service_account: account, mode: config.mode,
    host: config.hosts[0], scopes: ['https://www.googleapis.com/auth/bigquery'] }])));
  const auditQuery = vi.fn();
  const grant = vi.fn();
  const service = new ReleaseService({
    google, now: () => new Date(0), log: createLogger('vault'),
    core: { verify: async () => cap, grant },
    secrets: { credential: async () => credential, binding: () => ({ binding }) },
    pool: {
      query: async () => ({ rows: [{ group_id: claims.group_id, kind: 'native' }], rowCount: 0 }),
      connect: async () => ({ query: auditQuery, release: vi.fn() }),
    },
  } as unknown as ReleaseDeps);
  const logs = captureLogs();
  try {
    await expect(service.release({ capability: 'sensitive', credential_id: credential.id, delivery: 'proxy' }, 'runner'))
      .rejects.toMatchObject({ status: 403, code: 'release.not_allowed',
        message: 'the agent version may not use this credential this way' });
    expect(grant).not.toHaveBeenCalled();
    const entry = auditQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO audit_log'))?.[1];
    expect(entry[2]).toBe('credential.release_denied');
    expect(JSON.parse(entry[7])).toMatchObject({ reason, code: 'release.not_allowed' });
    const log = JSON.parse(logs.lines[0]!);
    expect(log).toMatchObject({ message: 'release denied', code: 'release.not_allowed', reason });
    if (reason === 'google_scopes_mismatch') {
      expect(log).toMatchObject({ host: config.hosts[0], service_account: account, scopes: scope });
    }
    expect(logs.text() + entry[7]).not.toMatch(/sensitive|request_policy|\/jobs/);
  } finally { logs.restore(); }
});
