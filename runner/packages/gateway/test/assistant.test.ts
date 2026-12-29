import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Config } from '@runbook/runner-shared/config';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import { ASSISTANT_STREAM, ASSISTANT_CHECK } from '@runbook/runner-shared/contracts/assistant';
import { sealSecret } from '@runbook/runner-shared/seal-client';
import { createJsonServer } from '@runbook/runner-shared/http';
import { createLogger } from '@runbook/runner-shared/log';
import { hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { createApiServer } from '../../api/src/server.ts';
import { AssertionVerifier } from '../../api/src/auth.ts';
import { assistantLedger } from '../../api/src/ledger/assistant.ts';
import { assistantRequest } from '../../api/src/resources/assistant.ts';
import { startHarness, insertCredential, GROUP, ORG, TOKENS, type Harness } from '../../vault/test/helpers.ts';
import { MaterialStore } from '../src/material.ts';
import { createGatewayServer } from '../src/server.ts';
import { assistantRoute } from '../src/model/assistant.ts';
import { testConnectionRoute } from '../src/egress/test-connection.ts';
import { providerModel } from '../src/model/providers.ts';

describe.skipIf(!hasTestDatabase)('core to runner assistant stream', () => {
  const log = createLogger('gateway');
  const servers: Server[] = [];
  async function listen(server: Server) {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  }
  const store = new MaterialStore();
  let h: Harness;
  let api: string;
  let gateway: string;
  const secret = 'fake-assistant-secret-123456789';
  const selection = { group_id: GROUP, profile_id: 'fast' };
  const call = () => ({
    ...selection,
    call_id: randomUUID(),
    caps: { org_day_usd: 1, org_month_usd: 2, user_day_usd: 1 },
    request: { prompt: [{ role: 'system', content: 'Hello' }], maxOutputTokens: 100 },
  });
  const send = (path: string, input?: unknown, signal?: AbortSignal) => {
    const body = JSON.stringify(input);
    const method = input ? 'POST' : 'GET';
    return fetch(api + path, {
      method,
      body,
      signal,
      headers: {
        'runbook-assertion': h.signAssertion(path, body ?? '', { htm: method, org_role: 'member', scopes: ['runner:read'] }),
      },
    });
  };
  let mode: 'normal' | 'echo' | 'stall' | 'late' = 'normal';
  let failureStatus: number | undefined;
  let providerSignal: AbortSignal | undefined;
  const providerAborted = () => providerSignal?.aborted;
  let calls = 0;
  let optionsSeen: unknown;
  let outputLimit: number | undefined;
  beforeAll(async () => {
    const config = {
      orgId: ORG,
      urls: {},
      outboundTokens: { api: 'ledger', gateway: 'assistant', vault: TOKENS.api },
    } as unknown as Config;
    const model = vi.fn<typeof providerModel>();
    gateway = await listen(
      createGatewayServer({ log, inboundTokens: { api: 'assistant', worker: 'worker', vault: TOKENS.gateway } }, store, [
        assistantRoute(config, store, model),
        testConnectionRoute(store),
      ]),
    );
    h = await startHarness({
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
          installId: 'install_test',
          coreUrl: 'https://core.example',
          fetch: async () => Response.json({ keys: [h.publicKey] }),
        }),
        (req) => assistantRequest(ledger, config, req),
      ),
    );
    const endpoint = 'https://model.example';
    const key = await insertCredential(h, { type: 'model-provider', config: { provider: 'anthropic', endpoint } });
    const blob = await sealSecret((await h.call('GET', '/internal/ingest-key')).json, {
      orgId: ORG,
      credentialId: key.id,
      field: 'api_key',
      expectedVersion: 0,
      bindingHash: key.hash,
      value: secret,
      now: h.clock.now,
    });
    expect((await h.call('POST', '/internal/seal', { blob })).status).toBe(200);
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
        optionsSeen = options.providerOptions;
        outputLimit = options.maxOutputTokens;
        dispatch?.();
        if (failureStatus) {
          const status = failureStatus;
          const message = 'private-prompt private-tool ' + secret;
          const error = status === 429 ? { error: { status: 'RESOURCE_EXHAUSTED', message } }
            : { type: 'error', error: { type: status === 403 ? message : 'invalid_request_error', message },
                request_id: status === 403 ? 'req_' + secret : 'req_fixture_' + status };
          return providerModel(_profile, _fields, () => _wrap!(async () => Response.json(error, {
            status, headers: status === 429 ? { 'x-request-id': '12345678-1234-1234-1234-123456789abc' } : {},
          }))).doStream(options);
        }
        if (mode === 'stall') {
          // The SDK has not sent a finish part, but the wire observer already
          // knows the cost of 50 input and 4 output tokens.
          const wire = _wrap!(async () => new Response('data: {"usage":{"input_tokens":50,"output_tokens":4}}\n\n'));
          await (await wire('https://model.example')).text();
        }
        providerSignal = options.abortSignal;
        return {
          stream: new ReadableStream({
            start(controller) {
              if (mode === 'stall') return;
              const text = mode === 'echo' ? secret : 'model answer';
              for (const delta of [text.slice(0, 9), text.slice(9)])
                controller.enqueue({ type: 'text-delta', id: 't', delta });
              if (mode === 'late') {
                controller.enqueue({ type: 'error', error: { statusCode: 400 } });
                controller.close();
                return;
              }
              controller.enqueue({
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'end_turn' },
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

  it('rejects unsigned callers and worker tokens, returns measured cost and prevents replay', async () => {
    for (const [path, method] of [
      [ASSISTANT_STREAM, 'POST'],
      [ASSISTANT_CHECK, 'POST'],
      ['/runner/v1/assistant/calls/' + randomUUID(), 'GET'],
    ] as const)
      expect((await fetch(api + path, { method, headers: { 'runbook-assertion': 'forged' } })).status).toBe(401);
    expect(
      (await fetch(gateway + '/assistant/stream', { method: 'POST', headers: { authorization: 'Bearer worker' } })).status,
    ).toBe(403);
    expect(await (await send(ASSISTANT_CHECK, selection)).json()).toMatchObject({
      ok: true,
      effort: 'low',
      context_window: 1_000_000,
      max_output_tokens: 128_000,
    });
    const input = call();
    const text = await (await send(ASSISTANT_STREAM, input)).text();
    expect(optionsSeen).toMatchObject({
      anthropic: { effort: 'low', thinking: { type: 'adaptive', display: 'updates' } },
    });
    expect(text).toContain('event: part');
    expect(text).toContain('"type":"finish"');
    expect(text).not.toContain('event: attempt');
    const done = JSON.parse(text.split('event: done\ndata: ')[1]!);
    expect(done).toMatchObject({
      call_id: input.call_id,
      effort: 'low',
      context_window: 1_000_000,
      max_output_tokens: 128_000,
      input_tokens: 100,
      output_tokens: 10,
      cost_usd: 0.00013,
      final: true,
    });
    expect(await (await send('/runner/v1/assistant/calls/' + input.call_id)).json()).toEqual({ ...done, status: 'settled' });
    expect(await (await send(ASSISTANT_STREAM, input)).text()).toContain('assistant.busy');
    expect(calls).toBe(1);
    expect(store.size).toBe(0);
  });
  it('clamps 32K output to remaining personal room, independently of the profile limit', async () => {
    const input = call();
    input.request.maxOutputTokens = 32_000;
    input.caps.user_day_usd = 0.01;
    const text = await (await send(ASSISTANT_STREAM, input)).text();
    expect(text).toContain('event: done');
    expect(outputLimit).toBeGreaterThanOrEqual(32);
    expect(outputLimit).toBeLessThan(3334);
    expect(text).toContain('"max_output_tokens":128000');
  });

  it('accepts a signed body above 4 MiB across every hop and rejects over 8 MiB', async () => {
    const input = call();
    input.request.maxOutputTokens = 32_000;
    input.caps = { org_day_usd: 100, org_month_usd: 100, user_day_usd: 100 };
    input.request.prompt[0]!.content = 'a'.repeat(4 * 1024 * 1024);
    expect(await (await send(ASSISTANT_STREAM, input)).text()).toContain('event: done');
    expect(outputLimit).toBe(32_000);
    input.request.prompt[0]!.content = 'a'.repeat(8 * 1024 * 1024);
    expect((await send(ASSISTANT_STREAM, input)).status).toBe(413);
  });

  it('refuses unaffordable requests and invalid options before dispatch', async () => {
    const count = calls;
    const input = call();
    input.caps.user_day_usd = 0.000001;
    expect(await (await send(ASSISTANT_STREAM, input)).text()).toContain('assistant.budget_reached');
    expect(await (await send(ASSISTANT_STREAM, { ...call(), request: { ...input.request, headers: {} } })).text()).toContain(
      'assistant.model_failed',
    );
    expect(calls).toBe(count);
  });
  it.each([
    [400, 'assistant.request_invalid', 'invalid_request_error', 'req_fixture_400'],
    [429, 'assistant.model_unavailable', 'RESOURCE_EXHAUSTED', '12345678-1234-1234-1234-123456789abc'],
    [503, 'assistant.model_unavailable', 'invalid_request_error', 'req_fixture_503'],
    [403, 'assistant.model_failed', 'unknown', undefined],
  ] as const)('records a safe provider %i rejection and releases the hold before retry', async (status, code, type, requestId) => {
    const input = call();
    input.request.maxOutputTokens = 32_000;
    input.caps.user_day_usd = 0.01;
    failureStatus = status;
    let text: string;
    try {
      text = await (await send(ASSISTANT_STREAM, input)).text();
    } finally {
      failureStatus = undefined;
    }
    expect(text.includes(code)).toBe(true);
    expect(JSON.parse(text.split('event: done\ndata: ')[1]!)).toMatchObject({ final: true, cost_usd: 0, input_tokens: 0, output_tokens: 0 });
    const record = h.logs.lines.map(line => JSON.parse(line)).find(row => row.provider_status === status && row.process === 'gateway');
    expect(record?.error_class).toBe(type);
    expect(record?.provider_request_id).toBe(requestId);
    for (const value of [secret, 'private-prompt', 'private-tool']) expect((h.logs.text() + text).includes(value)).toBe(false);
    if (requestId) expect(text.includes(requestId)).toBe(false);
    const retry = await (await send(ASSISTANT_STREAM, { ...input, call_id: randomUUID() })).text();
    expect(retry).toContain('model answer'.slice(0,9));
    expect(retry).toContain('event: done');
  });

  it('cannot retry a 400 as invalid input after the provider produced output', async () => {
    mode = 'late';
    try {
      const text = await (await send(ASSISTANT_STREAM, call())).text();
      expect(text).toContain('assistant.model_failed');
      expect(text).not.toContain('assistant.request_invalid');
      expect(text).toContain('"final":false');
    } finally {
      mode = 'normal';
    }
  });

  it('blocks a secret split across parts, emits a safe error then a provisional charge', async () => {
    mode = 'echo';
    const text = await (await send(ASSISTANT_STREAM, call())).text();
    expect(text).not.toContain(secret.slice(0, 9));
    expect(text).toContain('assistant.model_failed');
    expect(text).toContain('event: done');
    expect(text).toContain('"final":false');
    expect(h.logs.text()).not.toContain(secret);
  });
  it('isolates releases and settles on disconnect', async () => {
    mode = 'stall';
    providerSignal = undefined;
    const input = call();
    const abort = new AbortController();
    const response = await send(ASSISTANT_STREAM, input, abort.signal);
    await vi.waitFor(() => expect(providerSignal).toBeDefined());
    const id = 'rel_assistant_' + input.call_id;
    const release = store.get(id)!;
    expect(release.assistant).toBeDefined();
    expect(
      store.forStep({
        kind: 'capability',
        sub: release.step_run_id,
        claim_id: 'claim',
        runner_id: 'r',
        generation: 1,
        exp: Date.now(),
      } as GrantClaims),
    ).toHaveLength(0);
    const post = (path: string, token: string, body: unknown) =>
      fetch(gateway + path, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      });
    expect((await post('/internal/test', TOKENS.gateway, { release_id: id, request: {} })).status).toBe(404);
    expect((await post('/assistant/stream', 'assistant', { ...input, call_id: randomUUID() })).status).toBe(403);
    expect(
      (await post('/assistant/stream', 'assistant', { ...input, request: { ...input.request, maxOutputTokens: 101 } }))
        .status,
    ).toBe(403);
    const step = call();
    store.put({
      ...release,
      assistant: undefined,
      step_run_id: 'step',
      claim_id: 'claim',
      runner_id: 'r',
      generation: 1,
      release_id: 'rel_assistant_' + step.call_id,
    });
    expect((await post('/assistant/stream', 'assistant', step)).status).toBe(403);
    abort.abort();
    await response.body?.cancel().catch(() => {});
    await vi.waitFor(async () => {
      expect(providerAborted()).toBe(true);
      expect(!!store.get(id)).toBe(false);
      expect(await (await send('/runner/v1/assistant/calls/' + input.call_id)).json()).toMatchObject({
        status: 'settled',
        final: false,
        input_tokens: 50,
        output_tokens: 4,
        cost_usd: 0.000062,
      });
    });
  });

  it('aborts an in-flight provider on credential revocation and emits done last', async () => {
    mode = 'stall';
    providerSignal = undefined;
    const input = call();
    const response = await send(ASSISTANT_STREAM, input);
    await vi.waitFor(() => expect(providerSignal).toBeDefined());
    const release = store.get('rel_assistant_' + input.call_id)!;
    expect((await h.call('POST', '/internal/revoke', { credential_id: release.credential_id })).status).toBeLessThan(300);
    const text = await response.text();
    expect(providerAborted()).toBe(true);
    expect(text).toContain('assistant.model_failed');
    const done = JSON.parse(text.split('event: done\ndata: ')[1]!);
    expect(done).toMatchObject({ final: false, cost_usd: 0.000062 });
    expect(text).not.toContain(secret);
  });
});
