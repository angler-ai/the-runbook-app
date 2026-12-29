import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FakeGateway } from '@runbook/runner-shared/test-utils/fake-gateway';
import { hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { sealSecret } from '@runbook/runner-shared/seal-client';
import { VertexIdentity } from '../src/vertex-identity.ts';
import { GROUP, type Harness, insertCredential, ORG, startHarness, TOKENS } from './helpers.ts';

describe.skipIf(!hasTestDatabase)('vault assistant releases', () => {
  let h: Harness;
  let gateway: FakeGateway;
  let key: string;
  const secret = 'fake-assistant-model-key-1234567890';
  const input = { group_id: GROUP, profile_id: 'fast', request: { prompt: [] }, call_id: randomUUID() };
  async function call(op: string, token = TOKENS.api, body = input) {
    const payload = JSON.stringify(body);
    const res = await fetch(h.url + '/internal/assistant/' + op, {
      method: 'POST',
      body: payload,
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'runbook-assertion': h.signAssertion('/runner/v1/assistant/' + op, payload, { scopes: ['runner:read'], org_role: 'member' }),
      },
    });
    const text = await res.text();
    expect(text).not.toContain(secret);
    return { status: res.status, data: text && JSON.parse(text) };
  }
  beforeAll(async () => {
    gateway = await new FakeGateway(TOKENS.gateway).start();
    const vertexIdentity = new VertexIdentity({
      targets: [
        {
          project: 'example-project',
          locations: ['global'],
          service_account: 'runbook-vertex@example-project.iam.gserviceaccount.com',
        },
      ],
    });
    vi.spyOn(vertexIdentity, 'access').mockImplementation(async (_account, expiresAt) => ({
      material: { fields: { access_token: secret } },
      expiresAt,
    }));
    h = await startHarness({
      vertexIdentity,
      core: { baseUrl: gateway.url, releaseToken: TOKENS.release },
      gateway: { baseUrl: gateway.url, token: TOKENS.gateway },
    });
    const endpoint = 'https://model.example';
    const model = await insertCredential(h, { type: 'model-provider', config: { provider: 'anthropic', endpoint } });
    key = model.id;
    const blob = await sealSecret((await h.call('GET', '/internal/ingest-key')).json, {
      orgId: ORG,
      credentialId: key,
      field: 'api_key',
      expectedVersion: 0,
      bindingHash: model.hash,
      value: secret,
      now: h.clock.now,
    });
    expect((await h.call('POST', '/internal/seal', { blob })).status).toBe(200);
    await h.db.admin().query(`UPDATE credentials SET delivery='["model"]'`);
    await h.db.admin().query(
      `INSERT INTO providers(id,name,type,auth,credential_id,endpoint,sharing,models)
      VALUES ('main','main','anthropic','stored',$1,$2,'{"projects":"all"}',
        '[{"id":"m","input_usd_per_million":1,"output_usd_per_million":3}]')`,
      [key, endpoint],
    );
    await h.db.admin().query("INSERT INTO profiles(id,name,provider_id,model) VALUES ('fast','fast','main','m')");
  });
  afterAll(async () => {
    await h?.close();
    await gateway?.close();
  });
  it('requires organization-wide access and a fresh core assertion, then revokes a single-call release', async () => {
    expect((await call('stream', TOKENS.worker)).status).toBe(403);
    expect((await h.call('POST', '/internal/assistant/stream', input)).status).toBe(401);
    await h.db.admin().query(`UPDATE profiles SET sharing='{"projects":"all"}'`);
    expect((await call('check')).data.ok).toBe(false);
    expect((await call('stream')).status).toBe(403);
    await h.db.admin().query(`UPDATE profiles SET sharing='{}'`);
    await h.db.admin().query('UPDATE groups SET all_projects=true');
    expect((await call('check')).data.ok).toBe(false);
    expect((await call('stream')).status).toBe(403);
    await h.db.admin().query(`UPDATE profiles SET sharing='{"projects":"all"}'`);
    expect((await call('check')).data).toMatchObject({ ok: true, model: 'm', provider: 'anthropic' });
    expect(gateway.pushes).toHaveLength(0);
    expect((await call('stream')).status).toBe(200);
    const push = gateway.pushes[0]!;
    expect(push.step_run_id).toBe('assistant:' + input.call_id);
    expect(push.claim_id).toBeUndefined();
    expect(push.credential_id).toBe(key);
    expect(Date.parse(push.expires_at) - h.clock.now).toBeLessThanOrEqual(600000);
    expect((await h.call('POST', '/internal/revoke', { credential_id: key })).status).toBeLessThan(300);
    expect(gateway.material.size).toBe(0);
    expect((await h.db.admin().query('SELECT status FROM releases')).rows[0].status).toBe('revoked');
    expect(h.logs.text()).not.toContain(secret);
  });

  it('uses an allowlisted attached Vertex identity, ends the release and refuses Bedrock', async () => {
    const body = { ...input, profile_id: 'gemini', call_id: randomUUID() };
    await h.db.admin().query(`UPDATE groups SET all_projects=true;
      INSERT INTO providers(id,name,type,auth,project_id,region,endpoint,sharing,attached_binding_id,models)
      VALUES ('v','vertex','vertex-gemini','attached','example-project','global',
        'https://aiplatform.googleapis.com/v1/projects/example-project/locations/global/publishers/google/models',
        '{"projects":"all"}','vertex_attached:fixture','[{"id":"g","input_usd_per_million":1,"output_usd_per_million":2}]');
      INSERT INTO profiles(id,name,provider_id,model,sharing) VALUES ('gemini','gemini','v','g','{"projects":"all"}')`);
    expect((await call('check', TOKENS.api, body)).data).toMatchObject({ ok: true, effort: 'medium' });
    expect(h.vault.vertex.access).not.toHaveBeenCalled();
    expect((await call('stream', TOKENS.api, body)).status).toBe(200);
    const release = gateway.pushes.at(-1)!;
    expect(release.credential_id).toBe('vertex_attached:fixture');
    expect(Object.keys(release.material.fields)).toEqual(['access_token']);
    expect((await h.call('DELETE', '/internal/assistant/' + body.call_id)).status).toBe(204);
    expect(gateway.material.has(release.release_id)).toBe(false);
    await h.db.admin().query("UPDATE providers SET type='bedrock' WHERE id='v'");
    expect((await call('check', TOKENS.api, body)).data.ok).toBe(false);
    expect(h.logs.text()).not.toContain(secret);
  });
});
