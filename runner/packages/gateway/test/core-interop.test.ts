// The Rust test owns the session, signing keys and real Core HTTP client.
// Only the model provider is fake. No provider or external network is used.
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Config } from '@runbook/runner-shared/config';
import { sealSecret } from '@runbook/runner-shared/seal-client';
import { createJsonServer } from '@runbook/runner-shared/http';
import { createLogger } from '@runbook/runner-shared/log';
import { hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { createApiServer } from '../../api/src/server.ts';
import { AssertionVerifier } from '../../api/src/auth.ts';
import { assistantLedger } from '../../api/src/ledger/assistant.ts';
import { assistantRequest } from '../../api/src/resources/assistant.ts';
import { startHarness, insertCredential, GROUP, TOKENS, type Harness } from '../../vault/test/helpers.ts';
import { MaterialStore } from '../src/material.ts';
import { createGatewayServer } from '../src/server.ts';
import { assistantRoute } from '../src/model/assistant.ts';
import { testConnectionRoute } from '../src/egress/test-connection.ts';
import type { providerModel } from '../src/model/providers.ts';

const dir = process.env.RUNBOOK_INTEROP_DIR ?? '';
describe.skipIf(!hasTestDatabase || !dir)('real Core assistant client', () => {
  const { orgId: ORG, installId, jwks, port } = JSON.parse(process.env.RUNBOOK_INTEROP_CONFIG ?? '{}');
  const assertion = { coreUrl: 'https://runbooks.example', installId, fetch: async () => Response.json(jwks) };
  const log = createLogger('gateway');
  const servers: Server[] = [];
  async function listen(server: Server, bind = 0) {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(bind, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  }
  const store = new MaterialStore();
  let h: Harness;
  let api: string;
  let gateway: string;
  const secret = 'fake-assistant-secret-123456789';
  let calls = 0;
  beforeAll(async () => {
    const config = {
      orgId: ORG,
      urls: {},
      outboundTokens: { api: 'ledger', gateway: 'assistant', vault: TOKENS.api },
    } as unknown as Config;
    const model = vi.fn<typeof providerModel>();
    gateway = await listen(
      createGatewayServer(
        { log, inboundTokens: { api: 'assistant', worker: 'worker', vault: TOKENS.gateway } },
        store,
        [assistantRoute(config, store, model), testConnectionRoute(store)],
      ),
    );
    h = await startHarness({
      orgId: ORG,
      assertion: { ...assertion, fetch: async () => Response.json({ keys: [...jwks.keys, h.publicKey] }) },
      gateway: { baseUrl: gateway, token: TOKENS.gateway },
      core: { baseUrl: gateway, releaseToken: TOKENS.release },
    });
    const ledger = h.db.pool('scheduler');
    config.urls.api = await listen(
      createJsonServer({ log, inboundTokens: { gateway: 'ledger' }, routes: assistantLedger(ledger, ORG, () => {}) }),
    );
    config.urls.vault = h.url;
    config.urls.gateway = gateway;
    api = await listen(
      createApiServer(
        new AssertionVerifier({
          db: h.db.pool('api'),
          orgId: ORG,
          ...assertion,
        }),
        async (req) => {
          const result = await assistantRequest(ledger, config, req);
          if (existsSync(join(dir, 'drop')) && result.body instanceof ReadableStream) {
            // Cut the stream after settlement, before Core gets the final usage.
            return {
              body: result.body.pipeThrough(
                new TransformStream<Uint8Array, Uint8Array>({
                  transform(chunk, controller) {
                    if (!new TextDecoder().decode(chunk).includes('event: done')) controller.enqueue(chunk);
                  },
                }),
              ),
            };
          }
          return result;
        },
      ),
      port,
    );
    const endpoint = 'https://model.example';
    const key = await insertCredential(h, { type: 'model-provider', config: { provider: 'anthropic', endpoint } });
    await h.db.admin().query('UPDATE credentials SET org_id=$1 WHERE id=$2', [ORG, key.id]);
    const blob = await sealSecret((await h.call('GET', '/internal/ingest-key')).json, {
      orgId: ORG,
      credentialId: key.id,
      field: 'api_key',
      expectedVersion: 0,
      bindingHash: key.hash,
      value: secret,
      now: h.clock.now,
    });
    expect(
      (
        await h.call('POST', '/internal/seal', { blob }, TOKENS.api, {
          iss: assertion.coreUrl,
          aud: `runner:${installId}`,
          org_id: ORG,
        })
      ).status,
    ).toBe(200);
    await h.db.admin().query(`UPDATE groups SET all_projects=true; UPDATE credentials SET delivery='["model"]'`);
    await h.db.admin().query(
      `INSERT INTO providers(id,name,type,auth,credential_id,endpoint,sharing,models)
      VALUES ('main','main','anthropic','stored',$1,$2,'{"projects":"all"}',
      '[{"id":"claude-opus-5-6","input_usd_per_million":1,"output_usd_per_million":3}]')`,
      [key.id, endpoint],
    );
    await h.db.admin().query(
      `INSERT INTO profiles(id,name,provider_id,model,options,sharing)
          VALUES ('fast','fast','main','claude-opus-5-6','{"effort":"low"}','{"projects":"all"}')`,
    );
    model.mockImplementation((_profile, _fields, _wrap, dispatch) => ({
      specificationVersion: 'v4',
      provider: 'fixture',
      modelId: 'claude-opus-5-6',
      supportedUrls: {},
      async doGenerate() {
        throw new Error('unexpected');
      },
      async doStream(options) {
        calls++;
        dispatch?.();
        if (calls === 2) expect(options.prompt.some((m) => m.role === 'tool')).toBe(true);
        // The fourth call is a page summary: plain text in, no tools.
        if (calls === 4) {
          expect(options.tools ?? []).toEqual([]);
          expect(options.toolChoice?.type ?? 'auto').toBe('auto');
          expect(options.prompt.map((m) => m.role)).toEqual(['system', 'user']);
          expect(options.maxOutputTokens).toBe(4096);
        }
        return {
          stream: new ReadableStream({
            start(controller) {
              if (calls === 1) {
                controller.enqueue({
                  type: 'tool-call',
                  toolName: 'list_projects',
                  toolCallId: 'projects',
                  input: '{}',
                });
              } else {
                controller.enqueue({ type: 'text-delta', id: 't', delta: calls === 4 ? 'Two runs need you.' : 'Read the project list.' });
              }
              controller.enqueue({
                type: 'finish',
                finishReason: { unified: calls === 1 ? 'tool-calls' : 'stop', raw: 'end_turn' },
                usage: {
                  inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 10, reasoning: 0, text: 10 },
                },
              });
              controller.close();
            },
          }),
        };
      },
    }));
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    store.clear();
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    await h?.close();
  });

  it('serves signed checks, turns and reconciliation', async () => {
    writeFileSync(join(dir, 'ready'), JSON.stringify({ api, group: GROUP }));
    await vi.waitFor(() => expect(existsSync(join(dir, 'disable'))).toBe(true), { timeout: 30000 });
    await h.db.admin().query(`UPDATE profiles SET sharing='{"projects":"none"}'`);
    writeFileSync(join(dir, 'disabled'), '');
    await vi.waitFor(() => expect(existsSync(join(dir, 'finish'))).toBe(true), { timeout: 30000 });
    expect(calls).toBe(4);
  }, 65000);
});
