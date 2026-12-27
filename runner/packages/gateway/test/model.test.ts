import { expect, it, vi } from 'vitest';
import { vertexBinding } from '@runbook/runner-shared/vertex-binding';
import { generateModel } from '../src/model/endpoint.ts';
import { anthropicPrompt, invokeModel } from '../src/model/providers.ts';

const profile = {
  credentialId: 'credential', provider: 'anthropic' as const, model: 'test-model',
  endpoint: 'https://provider.example', inputUsdPerMillion: 10, outputUsdPerMillion: 20,
  maxOutputTokens: 1024,
};
const secret = 'provider-secret-fixture';
function setup() {
  const order: string[] = [];
  const deps = {
    resolve: vi.fn(async () => profile),
    material: () => ({
      fields: { api_key: secret },
      binding: { endpoint: profile.endpoint, provider: profile.provider },
    }),
    reserve: vi.fn(async () => { order.push('reserve'); return { reservation_id: 'reservation' }; }),
    invoke: vi.fn(async () => {
      order.push('call');
      return { text: secret, inputTokens: 10, outputTokens: 2 };
    }),
    settle: vi.fn(async () => { order.push('settle'); }),
    redact: (value: string, values: string[]) => values.reduce((s, match) => s.replaceAll(match, '[REDACTED]'), value),
  };
  return { deps, order };
}
const input = { capability: 'capability', profile: 'default', request: { prompt: 'test prompt', max_tokens: 5 } };

it('reserves_before_call_and_settles_after', async () => {
  const { deps, order } = setup();
  await generateModel(deps, input);
  expect(order).toEqual(['reserve', 'call', 'settle']);
  expect(deps.settle).toHaveBeenCalledWith(expect.objectContaining({
    reservation_id: 'reservation', actual_usd: 0.00014, usage: { input_tokens: 10, output_tokens: 2 },
  }));
});
it('refuses_call_when_ledger_returns_402', async () => {
  const { deps } = setup();
  const blocked = { ...deps, reserve: async () => ({ level: 'project' as const }) };
  await expect(generateModel(blocked, input)).rejects.toMatchObject({ status: 402, message: 'budget reached: project' });
  expect(deps.invoke).not.toHaveBeenCalled();
});
it.each([
  [{ level: 'environment', period: 'day' }, 'environment:day'],
  [{ level: 'agent', period: 'month' }, 'agent:month'],
  [{ level: 'step', period: 'step' }, 'step'],
  [{ level: 'secret-shaped value' }, 'unknown'],
] as const)('names the limiting scope %j of a refusal', async (refusal, scope) => {
  const { deps } = setup();
  const blocked = { ...deps, reserve: async () => refusal as never };
  await expect(generateModel(blocked, input)).rejects.toMatchObject({ status: 402, message: `budget reached: ${scope}` });
});
it('provider_key_never_reaches_worker', async () => {
  const { deps } = setup();
  expect(JSON.stringify(await generateModel(deps, input))).not.toContain(secret);
  deps.invoke.mockRejectedValueOnce(new Error(secret));
  await expect(generateModel(deps, input)).rejects.toMatchObject({ message: 'model call failed' });
});
it('prompt_caching_enabled_for_anthropic_by_default', () => {
  expect(anthropicPrompt('test')).toEqual([{
    role: 'user', content: 'test', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
  }]);
});
it('unknown_profile_for_agent_refused', async () => {
  const { deps } = setup();
  await expect(generateModel({ ...deps, resolve: async () => undefined }, input)).rejects.toMatchObject({ status: 403 });
  expect(deps.reserve).not.toHaveBeenCalled();
});

it('model_http_requires_explicit_operator_opt_in', async () => {
  const insecure = { ...profile, provider: 'openai-compatible' as const, endpoint: 'http://provider.example' };
  vi.stubEnv('RUNNER_ALLOW_HTTP_MODEL_ENDPOINTS', undefined);
  try {
    await expect(invokeModel(insecure, input.request, {})).rejects.toThrow('invalid model endpoint');
    vi.stubEnv('RUNNER_ALLOW_HTTP_MODEL_ENDPOINTS', 'true');
    await expect(invokeModel(insecure, input.request, {})).rejects.toThrow('model credential unavailable');
    await expect(invokeModel(profile, input.request, {})).rejects.toThrow('model credential unavailable');
  } finally {
    vi.unstubAllEnvs();
  }
});

it('refuses missing Vertex material before reserving or invoking', async () => {
  const { deps } = setup();
  const resolve = async () => ({ ...profile, provider: 'vertex' as const });
  await expect(generateModel({ ...deps, resolve }, input))
    .rejects.toMatchObject({ code: 'model.material_denied' });
  expect(deps.reserve).not.toHaveBeenCalled();
  expect(deps.invoke).not.toHaveBeenCalled();
});

it('enforces the signed profile, output cap, and absolute deadline before any provider work', async () => {
  const { modelRoute } = await import('../src/model/routes.ts');
  const { MaterialStore } = await import('../src/material.ts');
  const { loadRedaction } = await import('@runbook/runner-shared/redact');
  const now = Date.now();
  const claims = { runner_id: 'r', model_profile: 'fast', max_tokens: 4, timeout_ms: 1000, step_deadline_ms: now + 1000,
    exp: Math.ceil(now / 1000) + 60 } as Awaited<ReturnType<Parameters<typeof modelRoute>[1]['verifyCapability']>>;
  const route = modelRoute({ role: 'gateway', listen: { host: '', port: 0 }, urls: {},
    inboundTokens: {}, outboundTokens: {} },
  { verifyCapability: async () => claims },
  new MaterialStore(), await loadRedaction());
  const call = (profile: string, max_tokens: number, runnerId = 'r') => route.handle({
    caller: 'worker', runnerId, params: {}, body: { ...input, profile, request: { prompt: 'test', max_tokens } },
  });
  await expect(call('fast', 4, 'other-runner')).rejects.toMatchObject({ code: 'model.runner_denied' });
  await expect(call('deep', 4)).rejects.toMatchObject({ code: 'model.profile_denied' });
  await expect(call('fast', 5)).rejects.toMatchObject({ code: 'model.invalid' });
  claims.step_deadline_ms = now - 1;
  await expect(call('fast', 4)).rejects.toMatchObject({ code: 'model.claim_ended' });
});

it('reserves the full prompt through release renewal and scans only substantial secret fields', async () => {
  const { modelRoute } = await import('../src/model/routes.ts');
  const { MaterialStore } = await import('../src/material.ts');
  const { loadRedaction } = await import('@runbook/runner-shared/redact');
  const providers = await import('../src/model/providers.ts');
  const now = Date.now();
  const claims = { kind: 'capability', sub: 'step', claim_id: 'claim', generation: 1, runner_id: 'runner',
    exp: Math.floor(now / 1000) + 60, model_profile: 'default' } as Awaited<ReturnType<Parameters<typeof modelRoute>[1]['verifyCapability']>>;
  const store = new MaterialStore();
  const first = { claim_id: claims.claim_id, generation: claims.generation, runner_id: claims.runner_id,
    release_id: 'first', step_run_id: claims.sub, credential_id: profile.credentialId, delivery: 'model' as const,
    binding: { endpoint: profile.endpoint, provider: profile.provider },
    material: { fields: { api_key: secret, username: 'fixture-username' } }, expires_at: new Date(now + 60_000).toISOString() };
  store.put(first);
  store.put({ ...first, release_id: 'proxy', credential_id: 'proxy', delivery: 'proxy',
    material: { fields: { key: 'east' } } });
  const route = modelRoute({ role: 'gateway', listen: { host: '', port: 0 }, urls: { api: 'http://fixture' },
    inboundTokens: {}, outboundTokens: {} }, { verifyCapability: async () => claims }, store, await loadRedaction(), true);
  const reserves: number[] = [];
  const verified: unknown[] = [];
  let completedVerification = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/model/profile')) return Response.json({ ...profile, verification: 'profile-revision', cacheReadUsdPerMillion: 1, cacheWriteUsdPerMillion: 20 });
    if (url.endsWith('/model/verified')) {
      verified.push(JSON.parse(String(init.body)));
      await new Promise((resolve) => setTimeout(resolve, 15));
      completedVerification = true;
      return new Response(null, { status: 204 });
    }
    if (url.endsWith('/ledger/reserve')) {
      const { amount_usd } = JSON.parse(String(init.body));
      reserves.push(amount_usd);
      return Response.json({ reservation_id: 'hold', amount_usd });
    }
    return new Response(null);
  }));
  let text = 'Configured fixture-username in east.';
  const upstream = vi.spyOn(providers, 'providerModel').mockImplementation(() => ({
    specificationVersion: 'v4', provider: 'fixture', modelId: profile.model, supportedUrls: {},
    async doGenerate() { throw new Error('Unexpected generate'); },
    async doStream() {
    return { stream: new ReadableStream({ start(controller) {
      controller.enqueue({ type: 'text-delta', id: 't', delta: text });
      controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' },
        usage: { inputTokens: { total: 14_000, noCache: 0, cacheRead: 14_000, cacheWrite: 0 },
          outputTokens: { total: 10, reasoning: 0, text: 10 } } });
      controller.close();
    } }) };
  } }));
  const prompt = [{ role: 'system', content: 'fixture '.repeat(5000) }];
  const call = async () => new Response((await route.handle({ params: {}, caller: 'worker', runnerId: 'runner', body: {
    capability: 'cap', profile: 'default', request: { prompt, maxOutputTokens: 100 },
  } })).body as ReadableStream).text();
  try {
    const initial = await call();
    expect(initial).toContain(text);
    expect(completedVerification).toBe(true);
    expect(verified).toEqual([{ capability: 'cap', profile: 'default', verification: 'profile-revision' }]);
    expect(initial).not.toContain('secret_in_model_output');
    store.delete(first.release_id);
    store.put({ ...first, release_id: 'renewed' });
    prompt.push({ role: 'system', content: 'New turn.' });
    await call();
    expect(reserves[1]).toBeGreaterThan(reserves[0]!);
    text = secret;
    const blocked = await call();
    expect(blocked).toContain('secret_in_model_output');
    expect(blocked).not.toContain(secret);
    expect(verified).toHaveLength(2);
  } finally {
    upstream.mockRestore();
    vi.unstubAllGlobals();
    store.clear();
  }
});

it('blocks streamed model output that contains a credential value whose release ended earlier in the step', async () => {
  const { modelRoute } = await import('../src/model/routes.ts');
  const { MaterialStore } = await import('../src/material.ts');
  const { loadRedaction } = await import('@runbook/runner-shared/redact');
  const providers = await import('../src/model/providers.ts');
  const now = Date.now();
  const claims = { kind: 'capability', sub: 'step', claim_id: 'claim', generation: 1, runner_id: 'runner',
    exp: Math.floor(now / 1000) + 60, model_profile: 'default' } as Awaited<ReturnType<Parameters<typeof modelRoute>[1]['verifyCapability']>>;
  const store = new MaterialStore();
  const model = { claim_id: claims.claim_id, generation: claims.generation, runner_id: claims.runner_id,
    release_id: 'model', step_run_id: claims.sub, credential_id: profile.credentialId, delivery: 'model' as const,
    binding: { endpoint: profile.endpoint, provider: profile.provider },
    material: { fields: { api_key: secret } }, expires_at: new Date(now + 60_000).toISOString() };
  const retired = 'retired-proxy-secret-fixture';
  store.put(model);
  // A write release the vault ended once its keyed write was confirmed: its value is retired, not live.
  store.put({ ...model, release_id: 'write', credential_id: 'write', delivery: 'proxy', material: { fields: { key: retired } } });
  store.delete('write');
  const route = modelRoute({ role: 'gateway', listen: { host: '', port: 0 }, urls: { api: 'http://fixture' },
    inboundTokens: {}, outboundTokens: {} }, { verifyCapability: async () => claims }, store, await loadRedaction(), true);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/model/profile')) return Response.json(profile);
    if (url.endsWith('/ledger/reserve')) return Response.json({ reservation_id: 'hold', amount_usd: JSON.parse(String(init.body)).amount_usd });
    return new Response(null, { status: 204 });
  }));
  const upstream = vi.spyOn(providers, 'providerModel').mockImplementation(() => ({
    specificationVersion: 'v4', provider: 'fixture', modelId: profile.model, supportedUrls: {},
    async doGenerate() { throw new Error('Unexpected generate'); },
    async doStream() {
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: 'text-delta', id: 't', delta: `The token is ${retired}.` });
        controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' },
          usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, reasoning: 0, text: 5 } } });
        controller.close();
      } }) };
    } }));
  try {
    const output = await new Response((await route.handle({ params: {}, caller: 'worker', runnerId: 'runner', body: {
      capability: 'cap', profile: 'default', request: { prompt: [{ role: 'system', content: 'fixture prompt' }], maxOutputTokens: 100 },
    } })).body as ReadableStream).text();
    expect(output).toContain('secret_in_model_output');
    expect(output).not.toContain(retired);
    const sent = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith('/egress/audit'));
    expect(JSON.parse(String(sent?.[1]?.body))).toEqual({capability:'cap',action:'runner.secret_in_response',
      credential_id:profile.credentialId,detail:{}});
  } finally {
    upstream.mockRestore();
    vi.unstubAllGlobals();
    store.clear();
  }
});

it('treats a claim\'s first streamed call as a cold cache and the next one, soon after, as warm', async () => {
  const { modelRoute } = await import('../src/model/routes.ts');
  const { MaterialStore } = await import('../src/material.ts');
  const { loadRedaction } = await import('@runbook/runner-shared/redact');
  const providers = await import('../src/model/providers.ts');
  const now = Date.now();
  const claims = { kind: 'capability', sub: 'step', claim_id: 'claim', generation: 1, runner_id: 'runner',
    exp: Math.floor(now / 1000) + 60, model_profile: 'default' } as Awaited<ReturnType<Parameters<typeof modelRoute>[1]['verifyCapability']>>;
  const cachedProfile = { ...profile, cacheReadUsdPerMillion: 1, cacheWriteUsdPerMillion: 12.5 };
  const store = new MaterialStore();
  store.put({ claim_id: claims.claim_id, generation: claims.generation, runner_id: claims.runner_id,
    release_id: 'model', step_run_id: claims.sub, credential_id: profile.credentialId, delivery: 'model' as const,
    binding: { endpoint: profile.endpoint, provider: profile.provider },
    material: { fields: { api_key: secret } }, expires_at: new Date(now + 60_000).toISOString() });
  const route = modelRoute({ role: 'gateway', listen: { host: '', port: 0 }, urls: { api: 'http://fixture' },
    inboundTokens: {}, outboundTokens: {} }, { verifyCapability: async () => claims }, store, await loadRedaction(), true);
  const minimums: number[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/model/profile')) return Response.json(cachedProfile);
    if (url.endsWith('/ledger/reserve')) {
      const body = JSON.parse(String(init.body));
      minimums.push(body.minimum_usd);
      return Response.json({ reservation_id: 'hold', amount_usd: body.amount_usd });
    }
    return new Response(null, { status: 204 });
  }));
  const upstream = vi.spyOn(providers, 'providerModel').mockImplementation((_profile, _fields, _wrap, dispatched) => ({
    specificationVersion: 'v4', provider: 'fixture', modelId: profile.model, supportedUrls: {},
    async doGenerate() { throw new Error('Unexpected generate'); },
    async doStream() {
      dispatched?.();
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'end_turn' },
          usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, reasoning: 0, text: 5 } } });
        controller.close();
      } }) };
    } }));
  const cache = { anthropic: { cacheControl: { type: 'ephemeral' } } };
  const call = () => route.handle({ params: {}, caller: 'worker', runnerId: 'runner', body: {
    capability: 'cap', profile: 'default', request: { maxOutputTokens: 100, prompt: [
      { role: 'system', content: 's'.repeat(30_000), providerOptions: cache },
      { role: 'user', content: [{ type: 'text', text: 'u'.repeat(3_000) }], providerOptions: cache },
    ] } } }).then(async (reply) => new Response(reply.body as ReadableStream).text());
  try {
    await call();
    await call();
    expect(minimums).toHaveLength(2);
    expect(minimums[1]).toBeLessThan(minimums[0]! / 2);
  } finally {
    upstream.mockRestore();
    vi.unstubAllGlobals();
    store.clear();
  }
});

it('reserves the maximum input rate and settles Anthropic cache writes', async () => {
  const { deps } = setup();
  const pricedProfile = { ...profile, cacheWriteUsdPerMillion: 25, cacheReadUsdPerMillion: 1 };
  deps.resolve.mockResolvedValue(pricedProfile);
  const invoke = async () => ({ text: 'answer', inputTokens: 100, outputTokens: 2, cacheWriteTokens: 60, cacheReadTokens: 20 });
  await generateModel({ ...deps, invoke }, input);
  expect(deps.reserve.mock.calls[0]).toEqual([{
    concurrent_upper_usd: ((1024 + Buffer.byteLength(JSON.stringify(input.request))) * 25 + 5 * 20) / 1_000_000,
    // 'test prompt' is 11 ASCII characters: 4 tokens at 3 characters a token.
    capability: 'capability', kind: 'model', amount_usd: ((1024 + 4) * 25 + 5 * 20) / 1_000_000,
  }]);
  expect(deps.settle).toHaveBeenCalledWith({
    reservation_id: 'reservation', actual_usd: (20 * 10 + 60 * 25 + 20 * 1 + 2 * 20) / 1_000_000,
    usage: { input_tokens: 100, output_tokens: 2, cached_tokens: 20, cache_write_tokens: 60 },
  });
});

it('cancels a non-streaming provider body before the SDK can buffer beyond the byte limit', async () => {
  const egress = await import('../src/egress/fetch.ts');
  const chunk = new Uint8Array(1024 * 1024);
  let sent = 0;
  const cancel = vi.fn();
  const fetcher = vi.spyOn(egress, 'pinnedFetch').mockResolvedValueOnce(new Response(new ReadableStream({
    pull(controller) {
      if (sent++ < 20) controller.enqueue(chunk);
      else controller.close();
    },
    cancel,
  }), { headers: { 'content-type': 'application/json' } }));
  try {
    await expect(invokeModel(profile, input.request, { api_key: secret })).rejects.toThrow();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  } finally {
    fetcher.mockRestore();
  }
});

it('does not charge a reservation when the local egress policy blocks dispatch', async () => {
  const { deps } = setup();
  const local = { ...profile, endpoint: 'https://127.0.0.1' };
  await expect(generateModel({
    ...deps, resolve: async () => local, material: () => ({
      fields: { api_key: secret }, binding: { provider: local.provider, endpoint: local.endpoint },
    }),
    invoke: (profile, request, fields, dispatched, respond) => invokeModel(profile, request, fields, undefined, dispatched, respond),
  }, input)).rejects.toMatchObject({ code: 'model.call_failed' });
  expect(deps.settle).toHaveBeenCalledWith({ reservation_id: 'reservation', actual_usd: 0, usage: {} });
});

it('settles a non-streaming provider 503 at zero', async () => {
  const { deps } = setup();
  await expect(generateModel({ ...deps, async invoke(_profile, _request, _fields, dispatch, respond) {
    dispatch?.();
    respond?.(503);
    throw new Error('provider unavailable');
  } }, input)).rejects.toMatchObject({ code: 'model.call_failed' });
  expect(deps.settle).toHaveBeenCalledWith({ reservation_id: 'reservation', actual_usd: 0, usage: {} });
});

it('streams Vertex Claude with cache control, tools and a renewed token, then settles usage', async () => {
  const { modelRoute } = await import('../src/model/routes.ts');
  const { MaterialStore } = await import('../src/material.ts');
  const { loadRedaction } = await import('@runbook/runner-shared/redact');
  const fetcher = await import('../src/egress/fetch.ts');
  const now = Date.now();
  const claims = { kind: 'capability', sub: 'step', claim_id: 'claim', generation: 1, runner_id: 'runner',
    exp: Math.floor(now / 1000) + 60, model_profile: 'default' } as Awaited<ReturnType<Parameters<typeof modelRoute>[1]['verifyCapability']>>;
  const binding = vertexBinding('vertex', 'example-project', 'us-east5')!;
  const selected = { ...profile, provider: 'vertex', model: 'claude-sonnet-5-5', endpoint: binding.endpoint,
    vertexBinding: binding, inputUsdPerMillion: 2.2, outputUsdPerMillion: 11, cacheReadUsdPerMillion: 0.11, cacheWriteUsdPerMillion: 2.75 };
  const store = new MaterialStore();
  const rotated = 'fixture-rotated-vertex-token';
  const material = { claim_id: claims.claim_id, generation: claims.generation, runner_id: claims.runner_id,
    release_id: 'release', step_run_id: claims.sub, credential_id: profile.credentialId, delivery: 'model' as const,
    binding: { ...binding }, material: { fields: { access_token: 'fixture-initial-vertex-token' } },
    expires_at: new Date(now + 60_000).toISOString() };
  store.put(material);
  const route = modelRoute({ role: 'gateway', listen: { host: '', port: 0 }, urls: { api: 'http://fixture' },
    inboundTokens: {}, outboundTokens: {} }, { verifyCapability: async () => claims }, store, await loadRedaction(), true);
  const order: string[] = [];
  let settlement: { actual_usd: number; usage: unknown } | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/model/profile')) return Response.json(selected);
    if (url.endsWith('/ledger/reserve')) {
      order.push('reserve');
      store.put({ ...material, material: { fields: { access_token: rotated } } });
      return Response.json({ reservation_id: 'hold' });
    }
    order.push('settle');
    settlement = JSON.parse(String(init.body));
    return new Response(null);
  }));
  let echo = false;
  const upstream = vi.spyOn(fetcher, 'pinnedFetch').mockImplementation(async (url, init, dispatched) => {
    order.push('call');
    expect(String(url)).toBe(`${binding.endpoint}/claude-sonnet-5-5:streamRawPredict`);
    expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${rotated}`);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      anthropic_version: 'vertex-2023-10-16',
      messages: [{ role: 'user', content: [{ type: 'text', cache_control: { type: 'ephemeral' } }] }],
      tools: [{ name: 'read', input_schema: { type: 'object' } }],
    });
    dispatched?.();
    const events = [
      { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model: selected.model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 30, output_tokens: 0 } } },
      ...(echo ? [
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: rotated.slice(0, 14) } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: rotated.slice(14) } },
      ] : [
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-1', name: 'read', input: {} } },
        { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } },
      ]),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 8 } },
      { type: 'message_stop' },
    ];
    return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const call = async () => new Response((await route.handle({ params: {}, caller: 'worker', runnerId: 'runner', body: {
    capability: 'cap', profile: 'default', request: { prompt: [{ role: 'user', content: [{ type: 'text', text: 'test',
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } }] }], maxOutputTokens: 100,
      tools: [{ type: 'function', name: 'read', inputSchema: { type: 'object' } }] },
  } })).body as ReadableStream).text();
  try {
    store.put({ ...material, binding: { ...binding, project_id: 'other-project' } });
    await expect(call()).rejects.toMatchObject({ code: 'model.material_denied' });
    expect(order).toEqual([]);
    store.put(material);
    expect(await call()).toContain('"toolCallId":"tool-1"');
    expect(order).toEqual(['reserve', 'call', 'settle']);
    expect(settlement?.usage).toMatchObject({ input_tokens: 60, cached_tokens: 20, cache_write_tokens: 30, output_tokens: 8 });
    expect(settlement?.actual_usd).toBeCloseTo((10 * 2.2 + 20 * 0.11 + 30 * 2.75 + 8 * 11) / 1_000_000);
    echo = true;
    store.put(material);
    const blocked = await call();
    expect(blocked).toContain('secret_in_model_output');
    expect(blocked).not.toContain(rotated);
  } finally {
    upstream.mockRestore();
    vi.unstubAllGlobals();
    store.clear();
  }
});
