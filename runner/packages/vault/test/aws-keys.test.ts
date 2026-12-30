// `aws-keys` in the vault: what may be sealed, how the pair is split for the
// gateway, rotation, Test and what the metadata shows. AWS's documented
// example keys only.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AWS_IDENTITY_BODY } from '@runbook/runner-shared/aws-services';
import { FakeCore } from '@runbook/runner-shared/test-utils/fake-core';
import { FakeGateway } from '@runbook/runner-shared/test-utils/fake-gateway';
import { hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { sealSecret } from '@runbook/runner-shared/seal-client';
import { credentialBinding, typeImpl } from '../src/types/index.ts';
import { GROUP, type Harness, insertCredential, ORG, RUNNER, startHarness, TOKENS } from './helpers.ts';

const KEYS = { access_key_id: 'AKIAIOSFODNN7EXAMPLE', secret_access_key: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
const NEXT = { access_key_id: 'AKIAI44QH8DHBEXAMPLE', secret_access_key: 'je7MtGbClwBF/2Zp9Utk/h3yCo8nvbEXAMPLEKEY' };
const config = { regions: ['us-east-1'], services: ['logs', 'iam'] };

it('binds exact hosts and refuses anything else in the config', () => {
  expect(credentialBinding('aws-keys', config, 'all')).toEqual({ type: 'aws-keys', regions: ['us-east-1'], services: ['iam', 'logs'],
    hosts: ['iam.amazonaws.com', 'logs.us-east-1.amazonaws.com'], groups: 'all' });
  for (const bad of [{}, { ...config, regions: [] }, { ...config, regions: ['cn-north-1'] }, { ...config, regions: ['*'] },
    { ...config, services: ['s3'] }, { ...config, services: ['execute-api'] }, { ...config, hosts: ['evil.example'] },
    { ...config, request_policy: {} }, { ...config, secret_source: {} }]) {
    expect(() => credentialBinding('aws-keys', bad, 'all'), JSON.stringify(bad)).toThrow();
  }
  expect(typeImpl('aws-keys').testRequest(credentialBinding('aws-keys', config, 'all'), config))
    .toEqual({ method: 'POST', url: 'https://sts.us-east-1.amazonaws.com/', body: AWS_IDENTITY_BODY });
});

describe.skipIf(!hasTestDatabase)('AWS keys in the vault', () => {
  let h: Harness;
  let core: FakeCore;
  let gateway: FakeGateway;
  let credential: { id: string; hash: Buffer };

  beforeEach(async () => {
    const clock = { now: Date.now() };
    core = await new FakeCore({ now: () => clock.now, releaseToken: TOKENS.release }).start();
    gateway = await new FakeGateway(TOKENS.gateway).start();
    h = await startHarness({ clock, core: { baseUrl: core.url, releaseToken: TOKENS.release },
      gateway: { baseUrl: gateway.url, token: TOKENS.gateway } });
    credential = await insertCredential(h, { name: 'aws', type: 'aws-keys', config });
  });
  afterEach(async () => {
    await h?.close();
    await core?.close();
    await gateway?.close();
  });

  async function seal(value: string, expectedVersion = 0) {
    const blob = await sealSecret((await h.call('GET', '/internal/ingest-key')).json, { orgId: ORG, credentialId: credential.id,
      field: 'keys', expectedVersion, bindingHash: credential.hash, value, now: h.clock.now });
    return h.call('POST', '/internal/seal', { blob });
  }
  async function release(step: string) {
    const lease = core.leases.get(step) ?? core.lease(step, { credentials: [credential.id] });
    const { json } = await h.call('POST', '/internal/capability',
      { step_run_id: step, claim_id: lease.claim_id, generation: lease.generation, runner_id: RUNNER }, TOKENS.worker);
    return h.call('POST', '/internal/release', { capability: json.capability, credential_id: credential.id, delivery: 'proxy' }, TOKENS.worker);
  }

  it('refuses values that are not a long-lived key pair, without repeating them', async () => {
    for (const [value, reason] of [
      ['AKIAIOSFODNN7EXAMPLE', 'enter {'], [JSON.stringify({ access_key_id: KEYS.access_key_id }), 'enter {'],
      [JSON.stringify({ ...KEYS, session_token: 'token' }), 'enter {'],
      [JSON.stringify({ ...KEYS, access_key_id: 'ASIAIOSFODNN7EXAMPLE' }), 'temporary keys'],
      [JSON.stringify({ ...KEYS, access_key_id: 'AKIAIOSFODNN7EXAMPLE\n' }), 'must start with AKIA'],
      [JSON.stringify({ ...KEYS, secret_access_key: 'short' }), 'at least 40'],
    ] as const) {
      const refused = await seal(value);
      expect(refused.status, value).toBe(400);
      expect(refused.json.error.message).toContain(reason);
      expect(refused.text).not.toMatch(/IOSFODNN7|wJalr/);
    }
    expect(await h.vault.secrets.latestVersion(credential.id, 'keys')).toBeUndefined();
  });

  it('gives the gateway both halves, keeps a live release on its version and stops on revocation', async () => {
    await h.db.admin().query(`INSERT INTO agents (id, project_id, group_id, name, status, current_version_id)
      VALUES ('ag_checker', 'pr_ops', $1, 'checker', 'active', 'av_1')`, [GROUP]);
    await h.db.admin().query(`INSERT INTO agent_versions (id, agent_id, version, config, ceiling, created_by) VALUES ('av_1', 'ag_checker', 1, $1, '{}', 'us_admin')`,
      [JSON.stringify({ credentials: [{ credential_id: credential.id, delivery: 'proxy' }] })]);
    const sealed = await seal(JSON.stringify(KEYS));
    expect(sealed.status).toBe(200);
    const first = await release('sr_first');
    expect(first.status).toBe(200);
    expect(gateway.material.get(first.json.release_id)).toMatchObject({ credential_type: 'aws-keys', delivery: 'proxy',
      material: { fields: KEYS }, binding: { type: 'aws-keys', hosts: ['iam.amazonaws.com', 'logs.us-east-1.amazonaws.com'] } });
    expect(Object.keys(gateway.material.get(first.json.release_id)!.material.fields)).toEqual(['access_key_id', 'secret_access_key']);

    // Both halves rotate together: the live release keeps the old pair, a new one gets the new pair.
    expect((await seal(JSON.stringify(NEXT), 1)).status).toBe(200);
    h.clock.now += 430_000;
    core.leases.get('sr_first')!.deadline = Math.floor(h.clock.now / 1000) + 600;
    await h.vault.releases!.renewer.runDue();
    expect(gateway.pushes.at(-1)).toMatchObject({ release_id: first.json.release_id, material: { fields: KEYS } });
    const second = await release('sr_second');
    expect(gateway.material.get(second.json.release_id)?.material.fields).toEqual(NEXT);

    expect((await h.call('POST', '/internal/revoke', { credential_id: credential.id, destroy: false })).status).toBe(204);
    expect(gateway.material.size).toBe(0);
    expect((await release('sr_third')).status).toBe(403);

    const { rows } = await h.db.admin().query(`SELECT row_to_json(c)::text AS row FROM credentials c UNION ALL SELECT row_to_json(a)::text FROM audit_log a`);
    for (const text of [h.logs.text(), sealed.text, first.text, JSON.stringify(rows)]) {
      for (const value of [...Object.values(KEYS), ...Object.values(NEXT)]) expect(text).not.toContain(value);
    }
  });

  it('creates metadata with proxy delivery only, and no other storage or source', async () => {
    const create = (change: object) => h.call('POST', '/internal/credential-metadata',
      { name: 'aws-new', type: 'aws-keys', groups: [GROUP], sharing: { projects: ['project'] }, config, ...change });
    const created = await create({});
    expect(created.status).toBe(200);
    expect(created.json).toMatchObject({ type: 'aws-keys', status: 'needs_secret', delivery: ['proxy'], label: 'destructive',
      placeholder_eligible: false });
    const typo = await create({ name: 'aws-typo', config: { ...config, services: ['log'] } });
    expect(typo.status).toBe(400);
    expect(typo.json.error.message).toContain('services');
    const stored = await create({ name: 'aws-anthropic', storage: 'anthropic_vault', provider_id: 'prov' });
    expect(stored.json.error.code).toBe('credential.anthropic_vault_type');
  });
});
