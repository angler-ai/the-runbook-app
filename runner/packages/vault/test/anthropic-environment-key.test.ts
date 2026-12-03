import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { sealSecret } from '@runbook/runner-shared/seal-client';
import { ANTHROPIC_GROUP, GROUP, type Harness, insertCredential, ORG, startHarness, TOKENS } from './helpers.ts';

const path = '/internal/anthropic/environment-key';

describe.skipIf(!hasTestDatabase)('the Claude environment key', () => {
  let h: Harness;
  let key: string;
  let credentialId: string;
  beforeEach(async () => {
    h = await startHarness();
    key = `sk-ant-env-test-${randomUUID()}`;
    const credential = await insertCredential(h, { groups: [ANTHROPIC_GROUP] });
    credentialId = credential.id;
    const ingest = (await h.call('GET', '/internal/ingest-key')).json;
    const blob = await sealSecret(ingest, { orgId: ORG, credentialId, field: 'key', expectedVersion: 0,
      bindingHash: credential.hash, value: key, now: h.clock.now });
    expect((await h.call('POST', '/internal/seal', { blob })).status).toBe(200);
    const admin = h.db.admin();
    await admin.query("INSERT INTO environments(id,org_id,name) VALUES ('env',$1,'Environment')", [ORG]);
    await admin.query(`
      INSERT INTO providers(id,name,type,auth,sharing) VALUES ('provider','Claude','anthropic-api','stored','{"projects":"all"}');
      INSERT INTO profiles(id,name,provider_id,model,sharing) VALUES
        ('profile','Default','provider','claude-sonnet-5-5','{"projects":"all"}');
    `);
    await admin.query(`INSERT INTO environment_versions(id,environment_id,version,config)
      VALUES ('v1','env',1,$1)`, [{ sandbox: 'self_hosted', environment_key_credential_id: credentialId,
      environment_key_ma_environment_id: 'env_queue' }]);
    await admin.query(`INSERT INTO anthropic_environments VALUES ('v1','provider','hosted','env_queue',1)`);
    await admin.query(`INSERT INTO agents(id,project_id,group_id,name,status,current_version_id)
      VALUES ('agent','pr_ops',$1,'Agent','active','av')`, [ANTHROPIC_GROUP]);
    await admin.query(`INSERT INTO agent_versions(id,agent_id,version,config,ceiling,created_by)
      VALUES ('av','agent',1,'{"environment_id":"env","profiles":["profile"]}','{}','user')`);
  });
  afterEach(async () => h?.close());

  const release = (token = TOKENS.anthropicSandbox) => h.call('POST', path, { environment_id: 'env' }, token);

  it('releases and audits a key only for the sandbox worker', async () => {
    expect((await release(TOKENS.anthropic)).status).toBe(403);
    expect((await release(TOKENS.api)).status).toBe(403);
    const released = await release();
    expect(released.status).toBe(200);
    expect(released.json).toEqual({ environment_key: key });
    const { rows } = await h.db.admin().query(
      "SELECT resource_id, detail FROM audit_log WHERE action = 'anthropic.environment_key_released'");
    expect(rows).toEqual([{ resource_id: 'env', detail: expect.objectContaining({ credential_id: credentialId }) }]);
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(h.logs.text()).not.toContain(key);
  });

  it('refuses a key that is also a provider credential', async () => {
    // Bound around the environment checks (written directly): a provider's key is never an environment key.
    await h.db.admin().query(`INSERT INTO providers(id,name,type,auth,credential_id,sharing)
      VALUES ('provider_key','Claude key','anthropic-api','stored',$1,'{"projects":"all"}')`, [credentialId]);
    const refused = await release();
    expect(refused.status).toBe(403);
    expect(refused.json.error.code).toBe('anthropic.environment_key_unavailable');
    expect(refused.text).not.toContain(key);
  });

  it('refuses the old key for a replacement until explicitly bound to that queue', async () => {
    const admin = h.db.admin();
    await admin.query("UPDATE anthropic_environments SET ma_environment_id = 'env_replacement'");
    const request = (ma_environment_id: string) => h.call('POST', path, {
      environment_id: 'env', ma_environment_id,
    }, TOKENS.anthropicSandbox);
    expect((await request('env_replacement')).status).toBe(403);
    await admin.query(`INSERT INTO environment_versions(id,environment_id,version,config)
      VALUES ('v2','env',2,$1)`, [{ sandbox: 'cloud', environment_key_credential_id: credentialId,
      environment_key_ma_environment_id: 'env_replacement' }]);
    expect((await request('env_replacement')).json).toEqual({ environment_key: key });
    expect((await request('env_queue')).status).toBe(403);
  });

  it('refuses an environment without an eligible agent, provider, or explicit credential group', async () => {
    const admin = h.db.admin();
    await admin.query('UPDATE agents SET group_id = $1 WHERE id = $2', [GROUP, 'agent']);
    expect((await release()).status).toBe(403);
    await admin.query('UPDATE agents SET group_id = $1 WHERE id = $2', [ANTHROPIC_GROUP, 'agent']);
    await admin.query("UPDATE providers SET type = 'anthropic-google-cloud' WHERE id = 'provider'");
    expect((await release()).status).toBe(403);
    await admin.query("UPDATE providers SET type = 'anthropic-api' WHERE id = 'provider'");
    await admin.query(`UPDATE credentials SET groups = '"all"' WHERE id = $1`, [credentialId]);
    expect((await release()).status).toBe(403);
  });

  it('legacy_unbound_queue_key_is_refused', async () => {
    // A key credential that names no queue binds nothing, even for a queue recorded without a key requirement.
    await h.db.admin().query(`UPDATE environment_versions SET config = config - 'environment_key_ma_environment_id'`);
    expect((await release()).status).toBe(403);
    expect((await h.call('POST', path, { environment_id: 'env', ma_environment_id: 'env_queue' },
      TOKENS.anthropicSandbox)).status).toBe(403);
    const { rows } = await h.db.admin().query(
      "SELECT 1 FROM audit_log WHERE action = 'anthropic.environment_key_released'");
    expect(rows).toEqual([]);
  });

  it('releases_the_key_for_a_project_outside_its_sharing', async () => {
    // An environment key is shared with no project; the named group and the exact queue binding gate it.
    await h.db.admin().query(`UPDATE credentials SET sharing = '{"projects":"none"}' WHERE id = $1`, [credentialId]);
    expect((await release()).json).toEqual({ environment_key: key });
  });

  it('refuses a cloud environment', async () => {
    await h.db.admin().query(`UPDATE environment_versions SET config = config || '{"sandbox":"cloud"}'`);
    expect((await release()).status).toBe(403);
  });

  it('continues to release the key for an active agent pinned to an older self-hosted version after a cloud edit', async () => {
    const admin = h.db.admin();
    await admin.query(`INSERT INTO environment_versions(id,environment_id,version,config)
      VALUES ('v2','env',2,'{"sandbox":"cloud"}')`);
    // An agent without a pin still uses version 1 even after this edit.
    expect((await release()).json).toEqual({ environment_key: key });
    await admin.query(`UPDATE agent_versions SET config = config || '{"environment_version_id":"v1"}' WHERE id = 'av'`);
    expect((await release()).json).toEqual({ environment_key: key });
    await admin.query(`UPDATE agent_versions SET config = config || '{"environment_version_id":"v2"}' WHERE id = 'av'`);
    expect((await release()).status).toBe(403);
  });
});
