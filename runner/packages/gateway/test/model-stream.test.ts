import type { AnthropicProviderOptions } from '@ai-sdk/anthropic';
import { expect, it, vi } from 'vitest';
import type { LanguageModelV4StreamPart, LanguageModelV4Usage } from '@ai-sdk/provider';
import { gatewayModel } from '@runbook/runner-shared/gateway-model-provider';
import type { ModelProfile } from '../src/model/endpoint.ts';
import { reservationInput, streamModel, usageCost, validateCall } from '../src/model/stream.ts';

const profile: ModelProfile = {
  credentialId: 'fixture', provider: 'anthropic', model: 'claude-sonnet-5-5', endpoint: 'https://example.test',
  maxOutputTokens: 32000, inputUsdPerMillion: 2, outputUsdPerMillion: 10,
  cacheReadUsdPerMillion: 0.2, cacheWriteUsdPerMillion: 4,
};
const usage: LanguageModelV4Usage = {
  inputTokens: { total: 15100, noCache: 100, cacheRead: 15000, cacheWrite: 0 },
  outputTokens: { total: 70, reasoning: 50, text: 20 },
};
const finish = { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage } as const;
const events: LanguageModelV4StreamPart[] = [
  { type: 'reasoning-start', id: 'r' }, { type: 'reasoning-delta', id: 'r', delta: 'think' },
  { type: 'reasoning-end', id: 'r', providerMetadata: { anthropic: { signature: 'signed' } } },
  { type: 'tool-call', toolCallId: 'original', toolName: 'view', input: '{"path":"fixture"}' }, finish,
];
const defaults = () => ({
  signal: new AbortController().signal, availableMs: 5000, secrets: ['fixture-secret'],
  reserve: vi.fn(async () => ({ reservation_id: 'fixture', amount_usd: 0.1 })),
  settle: vi.fn(async () => undefined), finished: vi.fn(),
});

it('round trips signed reasoning, tool IDs, activity and raw finish usage', async () => {
  const deps = defaults();
  const request = { prompt: [{ role: 'assistant' as const,
    content: [{ type: 'reasoning' as const, text: 'thinking', providerOptions: { anthropic: { signature: 'signed' } } }] }],
  maxOutputTokens: 32000 };
  const model = gatewayModel('sonnet', {
    gatewayUrl: 'http://fixture', streaming: true, capability: () => 'cap', processToken: 'process', maxOutputTokens: 32000,
    async fetch(_url, init) {
      const input = JSON.parse(String(init?.body));
      expect(input.request).toEqual(request);
      const result = await streamModel(input, profile, { ...deps, async invoke(call, tick) {
        expect(call.maxOutputTokens).toBeLessThan(32000);
        tick();
        return { stream: new ReadableStream({ start(controller) {
          for (const event of events) controller.enqueue(event);
          controller.close();
        } }) };
      } });
      return new Response(result.body, { headers: result.headers });
    },
  });
  const result = await model.doStream(request);
  const actual: LanguageModelV4StreamPart[] = [];
  for await (const part of result.stream) actual.push(part);
  expect(actual).toEqual([{ type: 'raw', rawValue: { runnerActivity: true } }, ...events]);
  expect(deps.settle).toHaveBeenCalledWith(expect.objectContaining({ actual_usd: usageCost(profile, usage) }));
});

it('rejects worker-selected speed, arbitrary betas and server tools', () => {
  const request = { prompt: [{ role: 'system' as const, content: 'fixture' }], maxOutputTokens: 100 };
  for (const anthropic of [{ speed: 'fast' }, { anthropicBeta: ['unpriced'] }, { fallbacks: 'default' }]) {
    expect(() => validateCall(profile, { ...request, providerOptions: { anthropic } })).toThrow('not allowed');
  }
  expect(() => validateCall(profile, { ...request, tools: [{ type: 'provider', id: 'anthropic.fake', name: 'fake', args: {} }] }))
    .toThrow('not allowed');
});

it('settles cache discounts while reserving for full cache creation across turns', async () => {
  let remaining = 1;
  const cache = { anthropic: { cacheControl: { type: 'ephemeral' } } };
  const prompt: { role: 'system'; content: string; providerOptions?: typeof cache }[] =
    [{ role: 'system', content: 'fixture '.repeat(5000), providerOptions: cache }];
  for (let turn = 0; turn < 25; turn++) {
    const request = { prompt: [...prompt], maxOutputTokens: 32000 };
    // 40,000 ASCII characters, all of them possibly written to a fresh cache entry.
    expect(reservationInput(profile, request)).toBeGreaterThanOrEqual(Math.ceil(40_000 / 3) * 4 / 1_000_000);
    const result = await streamModel({ profile: profile.model, capability: 'cap', request }, profile, {
      ...defaults(),
      async reserve(reservation) {
        expect(reservation.minimum_usd).toBeLessThan(remaining);
        return { reservation_id: 'fixture', amount_usd: Math.min(remaining, reservation.amount_usd) };
      },
      async settle(settlement) { remaining -= settlement.actual_usd; },
      async invoke() {
        return { stream: new ReadableStream({ start(controller) { controller.enqueue(finish); controller.close(); } }) };
      },
    });
    expect(await new Response(result.body).text()).toContain('tool_use');
    prompt.push({ role: 'system', content: 'another turn' });
  }
  expect(remaining).toBeGreaterThan(0);
});

it('estimates tokens at three ASCII characters a token and one token per byte of anything else', async () => {
  const { estimateTokens } = await import('../src/model/pricing.ts');
  expect(estimateTokens('abcdef')).toBe(2);
  expect(estimateTokens('abcdefg')).toBe(3);
  expect(estimateTokens('界')).toBe(3);
  expect(estimateTokens('é')).toBe(2);
  expect(estimateTokens('🙂')).toBe(4);
});

it('prices the cached prefix at the read rate and only the new suffix at the write rate', async () => {
  const { estimateInput, finishHeadroom, promptLayout } = await import('../src/model/stream.ts');
  const cache = { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } };
  const result = (id: string, cached: boolean) => ({ role: 'tool' as const, content: [{ type: 'tool-result' as const,
    toolCallId: id, toolName: 'view', output: { type: 'text' as const, value: 'r'.repeat(30_000) },
    ...(cached && { providerOptions: cache }) }] });
  const call = (id: string) => ({ role: 'assistant' as const, content: [{ type: 'tool-call' as const, toolCallId: id, toolName: 'view', input: '{}' }] });
  const request = { maxOutputTokens: 32000, prompt: [
    { role: 'system' as const, content: 's'.repeat(15_000), providerOptions: cache },
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'investigate' }] },
    call('a'), result('a', false), call('b'), result('b', true), call('c'), result('c', true),
  ] };
  const { tokens, breaks } = promptLayout(request);
  expect(breaks).toHaveLength(3);
  expect(tokens).toBeGreaterThan(35_000);
  const estimate = estimateInput(profile, request);
  const [, prior, last] = breaks as [number, number, number];
  expect(estimate.worstUsd).toBeCloseTo(tokens * 4 / 1_000_000, 9);
  expect(estimate.expectedUsd).toBeCloseTo((prior * 0.2 + (last - prior) * 4 + (tokens - last) * 2) / 1_000_000, 9);
  expect(estimate.expectedUsd).toBeLessThan(estimate.worstUsd / 2);
  // The finish turn re-reads this prompt from cache and writes this call's
  // output plus one batch of tool results (96 KiB at 3 characters a token).
  expect(finishHeadroom(profile, request, 32000)).toBeCloseTo(
    (last * 0.2 + (tokens - last + 32000 + 32768 + 512) * 4 + 4096 * 10) / 1_000_000, 9);
  // Without cache control, everything is uncached input at the input rate.
  const plain = { maxOutputTokens: 100, prompt: [{ role: 'system' as const, content: 'x'.repeat(3000) }] };
  expect(estimateInput(profile, plain)).toMatchObject({ worstUsd: estimateInput(profile, plain).expectedUsd });
  expect(estimateInput(profile, plain).worstUsd).toBeCloseTo(promptLayout(plain).tokens * 2 / 1_000_000, 9);
});

it('sizes a cold call\'s minimum and output cap from its worst-case input', async () => {
  const { estimateInput, promptCacheTracker } = await import('../src/model/stream.ts');
  const cache = { anthropic: { cacheControl: { type: 'ephemeral' } } };
  const result = (id: string) => ({ role: 'tool' as const, content: [{ type: 'tool-result' as const,
    toolCallId: id, toolName: 'view', output: { type: 'text' as const, value: 'r'.repeat(30_000) }, providerOptions: cache }] });
  const call = (id: string) => ({ role: 'assistant' as const, content: [{ type: 'tool-call' as const, toolCallId: id, toolName: 'view', input: '{}' }] });
  const request = { maxOutputTokens: 32000, prompt: [
    { role: 'system' as const, content: 's'.repeat(30_000), providerOptions: cache },
    { role: 'user' as const, content: [{ type: 'text' as const, text: 'investigate' }] },
    call('a'), result('a'), call('b'), result('b'),
  ] };
  const { worstUsd, expectedUsd, outputRate } = estimateInput(profile, request);
  expect(expectedUsd).toBeLessThan(worstUsd / 1.5);
  // The ledger clamps the hold to room for 1,000 output tokens after a cold input.
  const room = worstUsd + 1000 * outputRate;
  const sized = async (cacheWarm: boolean | undefined) => {
    const reserve = vi.fn(async () => ({ reservation_id: 'fixture', amount_usd: room }));
    let cap: number | undefined;
    const result = await streamModel({ profile: profile.model, capability: 'cap', request }, profile, {
      ...defaults(), reserve, cacheWarm,
      async invoke(call) {
        cap = call.maxOutputTokens;
        return { stream: new ReadableStream({ start(controller) { controller.enqueue(finish); controller.close(); } }) };
      },
    });
    await new Response(result.body).text();
    return { minimum: (reserve.mock.calls[0] as unknown as [{ minimum_usd: number }])[0].minimum_usd, cap };
  };
  const cold = await sized(false);
  expect(cold.minimum).toBeCloseTo(worstUsd + 32 * outputRate, 9);
  expect(cold.cap).toBe(1000);
  const warm = await sized(undefined);
  expect(warm.minimum).toBeCloseTo(expectedUsd + 32 * outputRate, 9);
  expect(warm.cap).toBeGreaterThan(1000);

  let now = 0;
  const tracker = promptCacheTracker(300_000, () => now);
  expect(tracker.warm('claim')).toBe(false);
  tracker.dispatched('claim');
  now = 299_999;
  expect(tracker.warm('claim')).toBe(true);
  expect(tracker.warm('other')).toBe(false);
  now = 300_000;
  expect(tracker.warm('claim')).toBe(false);
});

it('reserves for dense tool definitions even when the system prompt repeats', () => {
  const prompt = [{ role: 'system' as const, content: 'fixture' }];
  const request = { prompt, tools: [{ type: 'function' as const, name: 'lookup',
    description: '界'.repeat(20_000), inputSchema: { type: 'object' as const } }] };
  // Each UTF-8 byte of a dense script counts as a token; nothing is cached.
  expect(reservationInput(profile, request)).toBeGreaterThanOrEqual(60_000 * 2 / 1_000_000);
});

it.each(['input-only', 'unknown', 'pre-dispatch'])('settles an interrupted %s call at what was measured', async (kind) => {
  const deps = defaults();
  const request = { prompt: [{ role: 'system' as const, content: 'fixture' }], maxOutputTokens: 100 };
  const result = await streamModel({ profile: profile.model, capability: 'cap', request, attemptLimit: 1 }, profile, {
    ...deps,
    async invoke(_call, activity, observe, dispatched) {
      if (kind === 'pre-dispatch') throw new Error('failed before sending');
      dispatched();
      if (kind === 'input-only') {
        activity();
        observe(profile.model, { inputTokens: { total: 4000, noCache: 4000, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: undefined, text: undefined, reasoning: undefined } });
      }
      return { stream: new ReadableStream({ start(controller) { controller.close(); } }) };
    },
  });
  await new Response(result.body).text();
  // Reported input is charged as measured (4,000 tokens at $2 per million),
  // provisionally; only a call the provider reported nothing for keeps its hold.
  expect(deps.settle).toHaveBeenCalledWith(expect.objectContaining({
    actual_usd: kind === 'pre-dispatch' ? 0 : kind === 'input-only' ? 0.008 : 0.1,
    ...(kind !== 'pre-dispatch' && { usage_pending: true }),
    usage: kind === 'input-only' ? expect.objectContaining({ input_tokens: 4000 }) : {},
  }));
});

it('keeps wire-observed input usage when the SDK finish only reports output', async () => {
  const deps = defaults();
  const request = { prompt: [{ role: 'system' as const, content: 'fixture' }], maxOutputTokens: 100 };
  const result = await streamModel({ profile: profile.model, capability: 'cap', request }, profile, {
    ...deps,
    async invoke(_call, _activity, observe) {
      observe(profile.model, { inputTokens: { total: 4000, noCache: 4000, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined } });
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ ...finish, usage: {
          inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        } });
        controller.close();
      } }) };
    },
  });
  await new Response(result.body).text();
  expect(deps.settle).toHaveBeenCalledWith(expect.objectContaining({
    actual_usd: 0.0081, usage: expect.objectContaining({ input_tokens: 4000, output_tokens: 10 }),
  }));
});

it('retries pre-byte overload and withholds a credential split across chunks', async () => {
  const deps = defaults();
  const invoke = vi.fn().mockRejectedValueOnce({ statusCode: 429, responseHeaders: { 'retry-after': '0.01' } })
    .mockResolvedValueOnce({ stream: new ReadableStream({ start(controller) {
      controller.enqueue({ type: 'text-delta', id: 'text', delta: 'fixture-' });
      controller.enqueue({ type: 'text-delta', id: 'text', delta: 'secret' });
      controller.close();
    } }) });
  const result = await streamModel({ profile: 'sonnet', capability: 'cap',
    request: { prompt: [{ role: 'system', content: 'fixture' }], maxOutputTokens: 100 } }, profile, { ...deps, invoke });
  const wire = await new Response(result.body).text();
  expect(wire).toContain('secret_in_model_output');
  expect(wire).not.toContain('fixture-');
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(deps.settle).toHaveBeenCalledWith(expect.objectContaining({ actual_usd: 0.1 }));
});

it('relays real Anthropic SDK parts from fixture wire events, including hidden pings and raw usage', async () => {
  const upstreamEvents = [
    { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: profile.model,
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 100, cache_read_input_tokens: 15000, cache_creation_input_tokens: 50, output_tokens: 0 } } },
    { type: 'ping' },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'fixture thinking' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'signed-fixture' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_fixture', name: 'view', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"fixture"}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 70 } },
    { type: 'message_stop' },
  ];
  const deps = defaults();
  const { providerModel } = await import('../src/model/providers.ts');
  const { observeProviderFetch } = await import('../src/model/stream-fetch.ts');
  const result = await streamModel({ capability: 'cap', profile: profile.model, request: {
    prompt: [{ role: 'system', content: 'fixture', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } } },
      { role: 'user', content: [{ type: 'text', text: 'Read a fixture.' }] }],
    maxOutputTokens: 1024,
    providerOptions: { anthropic: { thinking: { type: 'adaptive', display: 'updates' } } },
    tools: [{ type: 'function', name: 'view', inputSchema: { type: 'object', properties: { path: { type: 'string' } },
      required: ['path'], additionalProperties: false } }],
  } }, profile, {
    ...deps,
    invoke: (call, tick, observe) => providerModel(profile, { api_key: 'fixture-secret' }, () =>
      observeProviderFetch(async (_input, init) => {
        expect(JSON.parse(String(init?.body))).toMatchObject({
          model: profile.model, thinking: { type: 'adaptive', display: 'updates' },
          system: [{ cache_control: { type: 'ephemeral', ttl: '1h' } }],
        });
        return new Response(new ReadableStream({ start(controller) {
          for (const event of upstreamEvents) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
          controller.close();
        } }), { headers: { 'content-type': 'text/event-stream' } });
      }, tick, observe)).doStream(call),
  });
  const wire = await new Response(result.body).text();
  expect(wire).toContain('event: activity');
  expect(wire).toContain('signed-fixture');
  expect(wire).toContain('toolu_fixture');
  expect(wire).toContain('"raw":"tool_use"');
  expect(wire).toContain(profile.model);
  expect(wire).not.toContain('fixture-secret');
  expect(deps.settle).toHaveBeenCalledWith(expect.objectContaining({
    usage: { input_tokens: 15150, cached_tokens: 15000, cache_write_tokens: 50, output_tokens: 70 },
  }));
});

it('settles a complete fallback on the served model and keeps a broken fallback pending', async () => {
  const alternate = { ...profile, model: 'claude-fallback', inputUsdPerMillion: 8,
    cacheReadUsdPerMillion: 0.8, cacheWriteUsdPerMillion: 16, outputUsdPerMillion: 40 };
  for (const complete of [true, false]) {
    const deps = defaults();
    const result = await streamModel({ capability: 'cap', profile: profile.model, request: {
      prompt: [{ role: 'system', content: 'fixture' }], maxOutputTokens: 1000,
      providerOptions: { anthropic: { fallbacks: [{ model: alternate.model }] } },
    } }, { ...profile, servedPrices: [alternate] }, {
      ...deps,
      async invoke(_call, tick, observe) {
        tick();
        observe(alternate.model, usage);
        return { stream: new ReadableStream({ start(controller) {
          controller.enqueue({ type: 'response-metadata', modelId: alternate.model });
          controller.enqueue({ type: 'text-delta', id: 'text', delta: 'fixture output' });
          controller.enqueue(complete ? finish : { type: 'error', error: 'reset' });
          controller.close();
        } }) };
      },
    });
    expect(await new Response(result.body).text()).toContain(complete ? 'tool_use' : 'model.call_failed');
    // A broken fallback is charged its reported usage on the served model, provisionally.
    expect(deps.settle).toHaveBeenCalledWith(complete
      ? expect.objectContaining({ actual_usd: usageCost(alternate, usage) })
      : expect.objectContaining({ actual_usd: usageCost(alternate, usage), usage_pending: true }));
    if (complete) expect((deps.settle.mock.calls as unknown[][])[0]![0]).not.toHaveProperty('usage_pending');
  }
});

it('allows caller, citations, toolset metadata and compatible thought signatures only on parts', () => {
  const request = { prompt: [{ role: 'assistant' as const, content: [
    { type: 'text' as const, text: 'Cited', providerOptions: { anthropic: { citations: [] } } },
    { type: 'tool-call' as const, toolCallId: 'toolu_fixture', toolName: 'view', input: {},
      providerOptions: { anthropic: { caller: { type: 'direct' }, toolsetName: 'fixture' } } },
  ] }], maxOutputTokens: 100 };
  expect(() => validateCall(profile, request)).not.toThrow();
  const compatible = { ...profile, provider: 'openai-compatible' as const };
  const tool = { ...request.prompt[0]!.content[1]!, providerOptions: { runbook: { thoughtSignature: 'signed' } } };
  expect(() => validateCall(compatible, { ...request, prompt: [{ role: 'assistant', content: [tool] }] })).not.toThrow();
  expect(() => validateCall(profile, { ...request, providerOptions: { anthropic: { caller: { type: 'direct' } } } })).toThrow();
});

it.each(['disconnect', 'timeout'])('settles %s against upstream input usage and relayed output bytes', async (kind) => {
  const abort = new AbortController();
  const deps = defaults();
  const { providerModel } = await import('../src/model/providers.ts');
  const { observeProviderFetch } = await import('../src/model/stream-fetch.ts');
  const result = await streamModel({ profile: 'sonnet', capability: 'cap',
    request: { prompt: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }], maxOutputTokens: 500 } }, profile, {
    ...deps, signal: abort.signal, secrets: [],
    invoke: (call, tick, observe) => providerModel(profile, { api_key: 'fixture-secret' }, () =>
      observeProviderFetch(async () => new Response(new ReadableStream({
        start(controller) {
          const parts = [
            { type: 'message_start', message: { id: 'msg_partial', type: 'message', role: 'assistant', model: profile.model,
              content: [], stop_reason: null, stop_sequence: null,
              usage: { input_tokens: 100, cache_read_input_tokens: 15000, output_tokens: 1 } } },
            { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
            { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'abc'.repeat(250) } },
          ];
          controller.enqueue(new TextEncoder().encode(parts.map((part) => 'data: ' + JSON.stringify(part) + '\n\n').join('')));
        },
      }), { headers: { 'content-type': 'text/event-stream' } }), tick, observe)).doStream(call),
  });
  const reader = result.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const part = await reader.read();
    expect(part.done).toBe(false);
    if (decoder.decode(part.value).includes('abcabc')) break;
  }
  if (kind === 'disconnect') await reader.cancel();
  else {
    abort.abort(new Error('fixture timeout'));
    expect((await reader.read()).done).toBe(true);
  }
  await vi.waitFor(() => expect(deps.settle).toHaveBeenCalledWith(expect.objectContaining({
    usage: expect.objectContaining({ input_tokens: 15100, output_tokens: 250 }),
  })));
});

it('signals a permanent upstream error to the worker without repeating the request', async () => {
  const deps = defaults();
  const invoke = vi.fn().mockRejectedValue({ statusCode: 400, message: 'fixture sensitive error detail' });
  const result = await streamModel({ profile: 'sonnet', capability: 'cap',
    request: { prompt: [{ role: 'system', content: 'fixture' }], maxOutputTokens: 100 } }, profile, { ...deps, invoke });
  const wire = await new Response(result.body).text();
  expect(wire).toContain('model.permanent_failure');
  expect(wire).not.toContain('sensitive');
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('uses Haiku long-context rates only when total input exceeds 100K, including cache hits', () => {
  const price = { ...profile, model: 'claude-haiku-5-5', inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.5,
    cacheReadUsdPerMillion: 0.01, cacheWriteUsdPerMillion: 0.2, longContext: { aboveInputTokens: 100_000, multiplier: 5 } };
  const tokens = (total: number) => ({ ...usage, inputTokens: { total, cacheRead: total - 100, noCache: 100, cacheWrite: 0 } });
  expect(usageCost(price, tokens(100_000))).toBeCloseTo(0.001044, 9);
  expect(usageCost(price, tokens(100_001))).toBeCloseTo(0.00522005, 9);
});

it.each(['anthropic', 'vertex'] as const)('round trips %s wire requests with signed thinking and moving cache breaks', async (provider) => {
  const { claudeSettings } = await import('@runbook/runner-shared/claude-settings');
  const { modelCachePricing } = await import('@runbook/runner-shared/model-pricing');
  const endpoint = 'https://aiplatform.googleapis.com/v1/projects/example-project/locations/global/publishers/anthropic/models';
  const selected: ModelProfile = { ...profile, provider, ...modelCachePricing(provider, profile.model, 2),
    ...(provider === 'vertex' && { endpoint }) };
  const { runNativeAgent } = await import('../../worker/src/loop/native.ts');
  const { providerModel } = await import('../src/model/providers.ts');
  const { observeProviderFetch } = await import('../src/model/stream-fetch.ts');
  const deps = defaults();
  const upstreamRequests: unknown[] = [];
  const model = gatewayModel(profile.model, {
    gatewayUrl: 'http://fixture', streaming: true, capability: () => 'cap', processToken: 'fixture', maxOutputTokens: 1000,
    async fetch(_url, init) {
      const stream = await streamModel(JSON.parse(String(init?.body)), selected, {
        ...deps,
        invoke: (call, tick, observe) => providerModel(selected, provider === 'vertex' ? { access_token: 'fixture-secret' } : { api_key: 'fixture-secret' }, () =>
          observeProviderFetch(async (url, request) => {
            const headers = new Headers(request?.headers);
            if (provider === 'vertex') {
              expect(String(url)).toBe(endpoint + '/' + selected.model + ':streamRawPredict');
              expect(headers.get('authorization')).toBe('Bearer fixture-secret');
              expect(headers.has('x-api-key')).toBe(false);
              expect(headers.get('anthropic-beta')).not.toContain('mid-conversation-system-2026-04-07');
            }
            if (provider === 'anthropic' && upstreamRequests.length === 3) {
              expect(headers.get('anthropic-beta')).toContain('mid-conversation-system-2026-04-07');
            }
            expect(headers.get('anthropic-beta')).toContain('context-management-2025-06-27');
            expect(headers.get('anthropic-beta')).toContain('task-budgets-2026-03-13');
            expect(headers.get('anthropic-beta')).toContain('thinking-display-updates-2026-08-18');
            upstreamRequests.push(JSON.parse(String(request?.body)));
            const step = upstreamRequests.length;
            const first = step <= 3;
            const tool = first ? 'view' : 'submit_result';
            const toolId = first ? 'toolu_view_' + step : 'toolu_submit';
            const blocks = [
              { type: 'message_start', message: { id: 'msg_' + tool, type: 'message', role: 'assistant',
                model: profile.model, content: [], stop_reason: null, stop_sequence: null,
                usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 500, cache_creation_input_tokens: 200 } } },
              { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
              { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'fixture thinking' } },
              { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'signed-fixture' } },
              { type: 'content_block_stop', index: 0 },
              { type: 'content_block_start', index: 1, content_block: {
                type: 'tool_use', id: toolId, name: tool, input: {}, caller: { type: 'direct' },
              } },
              { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta',
                partial_json: first ? '{"path":"fixture"}' : JSON.stringify({
                  outputs: '{"ok":true}', summary: 'Read fixture', evidence: [{ claim: 'Read', tool_call_ids: ['call 1'] }], unverified: [],
                }),
              } },
              { type: 'content_block_stop', index: 1 },
              { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 70 } },
              { type: 'message_stop' },
            ];
            return new Response(blocks.map((part) => 'data: ' + JSON.stringify(part) + '\n\n').join(''),
              { headers: { 'content-type': 'text/event-stream' } });
          }, tick, observe)).doStream(call),
      });
      return new Response(stream.body, { headers: stream.headers });
    },
  });
  const result = await runNativeAgent({ model, ...claudeSettings(provider, selected.model, 'default'), system: 'Fixture.', input: 'Read fixture.', outputSchema: undefined,
    signal: new AbortController().signal,
    limits: { maxTurns: 3, maxTokens: 1000, maxOutputTokens: 1000, timeoutMs: 2000, idleMs: 1000, toolMs: 100, stallMs: 500 },
    tools: [{ name: 'view', description: 'Read', schema: { type: 'object' }, async call() { return 'fixture'; } }],
    async storeResult(id) { return '/runbook-results/' + id.replace(' ', '-') + '.txt'; },
  });
  expect(result).toMatchObject({ status: 'succeeded', outputs: { ok: true } });
  expect(upstreamRequests).toHaveLength(4);
  const ttl = { type: 'ephemeral', ttl: '1h' };
  const settings = {
    thinking: { type: 'adaptive', display: 'updates' },
    output_config: { effort: 'medium', task_budget: { type: 'tokens', total: 99304 } },
    context_management: { edits: [
      { type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 2 } },
      { type: 'clear_tool_uses_20250919', trigger: { type: 'input_tokens', value: 100_000 },
        keep: { type: 'tool_uses', value: 3 }, clear_at_least: { type: 'input_tokens', value: 20_000 } },
    ] },
    ...(provider === 'vertex' ? { anthropic_version: 'vertex-2023-10-16' } : { model: selected.model }),
  };
  for (const [i, request] of upstreamRequests.entries()) {
    expect(request).toMatchObject(settings);
    if (provider === 'vertex') expect(request).not.toHaveProperty('model');
    const body = request as { system: unknown[]; messages: { role: string; content: Record<string, unknown>[] }[] };
    expect(body.system.at(-1)).toEqual({ type: 'text', text: 'Fixture.', cache_control: ttl });
    const results = body.messages.flatMap(({ content }) => content.filter(({ type }) => type === 'tool_result'));
    expect(results).toEqual(Array.from({ length: i }, (_, j) => ({
      type: 'tool_result', tool_use_id: 'toolu_view_' + (j + 1), content: '[call ' + (j + 1) + ']\nfixture\n[Saved result: /runbook-results/call-' + (j + 1) + '.txt]',
      ...(j >= i - 2 && { cache_control: ttl }),
    })));
    expect(JSON.stringify(request).match(/"cache_control":/g)?.length).toBe(1 + Math.min(i, 2));
    if (i > 0) expect(body.messages[1]?.content).toEqual([
      { type: 'thinking', thinking: 'fixture thinking', signature: 'signed-fixture' },
      { type: 'tool_use', id: 'toolu_view_1', name: 'view', input: { path: 'fixture' }, caller: { type: 'direct' } },
    ]);
  }
  expect(upstreamRequests[3]).toMatchObject({ messages: expect.arrayContaining([{
    role: 'system', content: [{ type: 'text', text: 'This tool call has returned the same result three times. Try a different approach.\n\n' +
      'This is your final turn. Only submit_result and report_blocked can be executed.' }],
  }]) });
  expect(deps.settle).toHaveBeenCalledWith(expect.objectContaining({
    // Sonnet 5.5 reads cache at $0.10 per million on the Claude API and Vertex.
    actual_usd: expect.closeTo((100 * 2 + 500 * 0.1 + 200 * 4 + 70 * 10) / 1_000_000, 10),
    usage: expect.objectContaining({ cached_tokens: 500, cache_write_tokens: 200 }),
  }));
});

// A $1 step cap with a realistic Sonnet agent: large tool results, cache
// breakpoints on the system prompt and the last two tool results. The ledger
// stub applies the runner ledger's rule (room = cap - reserved - spent -
// protected headroom; refuse when room < minimum; clamp the hold to room).
it('lets a Sonnet agent use its $1 step cap instead of refusing it at a few cents', async () => {
  const { claudeSettings } = await import('@runbook/runner-shared/claude-settings');
  const { modelCachePricing } = await import('@runbook/runner-shared/model-pricing');
  const { runNativeAgent } = await import('../../worker/src/loop/native.ts');
  const { providerModel } = await import('../src/model/providers.ts');
  const { observeProviderFetch } = await import('../src/model/stream-fetch.ts');
  const sonnet: ModelProfile = { ...profile, inputUsdPerMillion: 3, outputUsdPerMillion: 15, maxOutputTokens: 32000,
    ...modelCachePricing('anthropic', profile.model, 3) };
  const ledger = { cap: 1, spent: 0, reserved: 0, refusals: [] as number[] };
  const holds = new Map<string, number>();
  let previousTokens = 0;
  let calls = 0;
  const model = gatewayModel(profile.model, {
    gatewayUrl: 'http://fixture', streaming: true, capability: () => 'cap', processToken: 'fixture', maxOutputTokens: 32000,
    async fetch(_url, init) {
      try {
        const stream = await streamModel(JSON.parse(String(init?.body)), sonnet, {
          ...defaults(),
          async reserve(hold) {
            const room = ledger.cap - ledger.reserved - ledger.spent - (hold.headroom_usd ?? 0);
            if (room < hold.minimum_usd!) {
              ledger.refusals.push(ledger.spent);
              return { level: 'step', period: 'step' };
            }
            const amount = Math.min(hold.amount_usd, room);
            const id = `hold-${holds.size}`;
            holds.set(id, amount);
            ledger.reserved += amount;
            return { reservation_id: id, amount_usd: amount };
          },
          async settle(settlement) {
            ledger.reserved -= holds.get(settlement.reservation_id)!;
            ledger.spent += settlement.actual_usd;
          },
          invoke: (call, tick, observe) => providerModel(sonnet, { api_key: 'fixture-secret' }, () =>
            observeProviderFetch(async (_url, request) => {
              // Usage as the provider reports it: about 3.5 characters a token,
              // the previous request read from cache and the new suffix written.
              const tokens = Math.ceil(String(request?.body).length / 3.5);
              const read = previousTokens;
              previousTokens = tokens;
              calls++;
              const view = calls <= 5;
              const tool = view ? 'view' : 'submit_result';
              const input = view ? { path: `logs/part-${calls}.txt` }
                : { outputs: '{"ok":true}', summary: 'Read the logs', evidence: [{ claim: 'Read', tool_call_ids: ['call 1'] }], unverified: [] };
              const blocks = [
                { type: 'message_start', message: { id: 'msg_' + calls, type: 'message', role: 'assistant', model: sonnet.model,
                  content: [], stop_reason: null, stop_sequence: null,
                  usage: { input_tokens: 20, output_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: tokens - read - 20 } } },
                { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_' + calls, name: tool, input: {} } },
                { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
                { type: 'content_block_stop', index: 0 },
                { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 600 } },
                { type: 'message_stop' },
              ];
              return new Response(blocks.map((part) => 'data: ' + JSON.stringify(part) + '\n\n').join(''),
                { headers: { 'content-type': 'text/event-stream' } });
            }, tick, observe)).doStream(call),
        });
        return new Response(stream.body, { headers: stream.headers });
      } catch (error) {
        return Response.json({ error: { message: (error as Error).message } }, { status: (error as { status: number }).status });
      }
    },
  });
  const log = (part: number) => Array.from({ length: 300 }, (_, line) =>
    `2026-12-16T10:${String(line % 60).padStart(2, '0')}:00Z worker-${part} INFO processed batch ${part * 1000 + line} rows=${line * 17} latency_ms=${line % 97}`).join('\n');
  const result = await runNativeAgent({ model, ...claudeSettings('anthropic', sonnet.model, 'default'),
    system: 'You investigate alerts. '.repeat(200), input: 'Investigate the latency alert. Read logs/part-1.txt to logs/part-5.txt.',
    outputSchema: undefined, signal: new AbortController().signal,
    limits: { maxTurns: 20, maxTokens: 200_000, maxOutputTokens: 32000, timeoutMs: 10_000, idleMs: 5000, toolMs: 1000, stallMs: 2000 },
    tools: [{ name: 'view', description: 'Read a file', schema: { type: 'object', properties: { path: { type: 'string' } } },
      async call(args) { return log(Number(/part-(\d+)/.exec(String((args as { path?: string }).path))?.[1] ?? 0)); } }],
    async storeResult(id) { return '/runbook-results/' + id.replace(' ', '-') + '.txt'; },
  });
  expect(ledger.refusals).toEqual([]);
  expect(result).toMatchObject({ status: 'succeeded', outputs: { ok: true } });
  expect(calls).toBe(6);
  // Real spend stays a small part of the cap.
  expect(ledger.spent).toBeGreaterThan(0.05);
  expect(ledger.spent).toBeLessThan(0.5);
});

it('keeps a worker stream alive throughout Retry-After backoff', async () => {
  const { nativeTurn } = await import('../../worker/src/loop/native-turn.ts');
  const deps = defaults();
  const request = { prompt: [{ role: 'system' as const, content: 'fixture' }], maxOutputTokens: 100 };
  const invoke = vi.fn()
    .mockRejectedValueOnce({ statusCode: 429, responseHeaders: { 'retry-after': '0.65' } })
    .mockImplementation(async () => ({ stream: new ReadableStream({ start(controller) {
      controller.enqueue(finish);
      controller.close();
    } }) }));
  const model = gatewayModel(profile.model, {
    gatewayUrl: 'http://fixture', streaming: true, capability: () => 'cap', processToken: 'fixture', maxOutputTokens: 100,
    async fetch(_url, init) {
      const result = await streamModel(JSON.parse(String(init?.body)), profile, { ...deps, invoke });
      return new Response(result.body, { headers: result.headers });
    },
  });
  const activity = vi.fn();
  await expect(nativeTurn(model, request, deps.signal, 450, activity, () => undefined, () => undefined))
    .resolves.toMatchObject({ finish });
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(activity.mock.calls.length).toBeGreaterThanOrEqual(3);
});

it('clamps a finish turn to what the reservation can afford', async () => {
  const deps = defaults();
  const request = { prompt: [{ role: 'system' as const, content: 'fixture' }], maxOutputTokens: 4096 };
  const inputUsd = reservationInput(profile, request);
  const result = await streamModel({ profile: profile.model, capability: 'cap', request, endgame: true }, profile, {
    ...deps,
    async reserve(hold) {
      expect(hold.headroom_usd).toBeUndefined();
      expect(hold.amount_usd).toBeCloseTo(inputUsd + 4096 * 10 / 1_000_000);
      return { reservation_id: 'small-hold', amount_usd: inputUsd + 128 * 10 / 1_000_000 };
    },
    async invoke(call) {
      expect(call.maxOutputTokens).toBe(128);
      return { stream: new ReadableStream({ start(controller) { controller.enqueue(finish); controller.close(); } }) };
    },
  });
  expect(await new Response(result.body).text()).toContain('tool_use');
});

it('reserves finish-turn input room for the next tool batch', async () => {
  const request = { prompt: [{ role: 'system' as const, content: 'fixture' }], maxOutputTokens: 2048 };
  const next = { ...request, prompt: [{ role: 'system' as const, content: 'fixture' + 'x'.repeat(96 * 1024) }] };
  await expect(streamModel({ profile: profile.model, capability: 'cap', request, endgame: false }, profile, {
    ...defaults(),
    async reserve(hold) {
      expect(hold.headroom_usd).toBeGreaterThanOrEqual(reservationInput(profile, next) + 4096 * 10 / 1_000_000);
      return { level: 'step' };
    },
    async invoke() { throw new Error('should not invoke'); },
  })).rejects.toMatchObject({ code: 'model.budget_reached' });
});

it('carries an environment daily cap to the worker instead of rewriting it to unknown', async () => {
  const request = { prompt: [{ role: 'system' as const, content: 'fixture' }], maxOutputTokens: 100 };
  const model = gatewayModel('sonnet', {
    gatewayUrl: 'http://fixture', streaming: true, capability: () => 'cap', processToken: 'process', maxOutputTokens: 100,
    async fetch(_url, init) {
      try {
        await streamModel(JSON.parse(String(init?.body)), profile, { ...defaults(),
          async reserve() { return { level: 'environment', period: 'day' }; },
          async invoke() { throw new Error('should not invoke'); } });
      } catch (error) {
        return Response.json({ error: { message: (error as Error).message } }, { status: (error as { status: number }).status });
      }
      throw new Error('expected a refusal');
    },
  });
  await expect(model.doStream(request)).rejects.toThrow(/^budget reached: environment:day$/);
});

it.each([
  ['claude-haiku-5-5', 'cheap', undefined, { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'low' } }],
  ['claude-sonnet-5-5', 'default', undefined, { thinking: { type: 'adaptive', display: 'updates' }, output_config: { effort: 'medium' } }],
  ['claude-opus-5-5', 'deep', 'medium', { thinking: { type: 'adaptive', display: 'updates' }, output_config: { effort: 'medium' } }],
  ['claude-opus-5-6', 'deep', 'medium', { thinking: { type: 'adaptive', display: 'updates' }, output_config: { effort: 'medium' } }],
  ['claude-sonnet-5-6', 'deep', 'medium', { thinking: { type: 'adaptive', display: 'updates' }, output_config: { effort: 'medium' } }],
  ['claude-opus-4-6', 'deep', undefined, { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } }],
  ['claude-haiku-4-5-20251001', 'cheap', undefined, {}],
] as const)('sends supported thinking and effort on the %s wire', async (model, name, override, expected) => {
  const { providerModel } = await import('../src/model/providers.ts');
  const { claudeSettings } = await import('@runbook/runner-shared/claude-settings');
  const options = claudeSettings('anthropic', model, name, override).modelOptions satisfies AnthropicProviderOptions;
  const stop = model.endsWith('-5-6') ? 'schema_enforcement_failed' : 'end_turn';
  const wire = vi.fn(async (_input: Parameters<typeof fetch>[0], request?: RequestInit) => {
    const { thinking, output_config, tool_choice } = JSON.parse(String(request?.body));
    expect(tool_choice).toBeUndefined();
    expect({ ...(thinking && { thinking }), ...(output_config && { output_config }) }).toEqual(expected);
    const events = [
      { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model,
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } },
      { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ];
    return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  });
  const response = await providerModel({ ...profile, model }, { api_key: 'fixture' }, () => wire).doStream({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }],
    providerOptions: { anthropic: { ...options } }, maxOutputTokens: 2048,
  });
  const parts: LanguageModelV4StreamPart[] = [];
  for await (const part of response.stream) parts.push(part);
  expect(parts.at(-1)).toMatchObject({ type: 'finish', finishReason: { raw: stop } });
  expect(wire).toHaveBeenCalledOnce();
});

it.each([400, 429, 500, 503, 529])('settles definitive provider rejection %s at zero', async (statusCode) => {
  const deps = defaults();
  const result = await streamModel({ profile: profile.model, capability: 'cap', attemptLimit: 1,
    request: { prompt: [{ role: 'system', content: 'fixture' }], maxOutputTokens: 100 } }, profile, {
    ...deps, async invoke(_call, _activity, _observe, dispatched) {
      dispatched();
      throw { statusCode };
    },
  });
  await new Response(result.body).text();
  expect(deps.settle).toHaveBeenCalledWith({ reservation_id: 'fixture', actual_usd: 0, usage: {} });
});

it.each([false, true])('keeps dispatched output-only zero usage pending (prior 5xx: %s)', async (retry) => {
  const deps = defaults();
  let attempts = 0;
  const result = await streamModel({ profile: profile.model, capability: 'cap', attemptLimit: 2,
    request: { prompt: [{ role: 'system', content: 'fixture' }], maxOutputTokens: 100 } }, profile, {
    ...deps, async invoke(_call, _activity, observe, dispatched) {
      dispatched();
      if (++attempts === 1 && retry) throw { statusCode: 500 };
      observe(profile.model, { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 0, text: undefined, reasoning: undefined } });
      return { stream: new ReadableStream({ start(controller) { controller.close(); } }) };
    },
  });
  await new Response(result.body).text();
  expect(attempts).toBe(retry ? 2 : 1);
  expect(deps.settle).toHaveBeenCalledWith(expect.objectContaining({ actual_usd: 0.1, usage_pending: true }));
});

it('keeps a broken 2xx stream pending and records observed input usage', async () => {
  const deps = defaults();
  const { providerModel } = await import('../src/model/providers.ts');
  const { observeProviderFetch, streamResponseLimit } = await import('../src/model/stream-fetch.ts');
  const limited = { ...profile, maxResponseBytes: 512 };
  const upstream = [
    { type: 'message_start', message: { id: 'msg_limited', type: 'message', role: 'assistant', model: profile.model,
      content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'overflow'.repeat(100) } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 200 } },
    { type: 'message_stop' },
  ];
  const result = await streamModel({ profile: profile.model, capability: 'cap', attemptLimit: 1,
    request: { prompt: [{ role: 'system', content: 'fixture' }], maxOutputTokens: 100 } }, limited, {
    ...deps,
    invoke: (call, tick, observe, dispatched, respond) => providerModel(limited, { api_key: 'fixture-secret' }, () =>
      observeProviderFetch(async () => new Response(new ReadableStream({
        start(controller) {
          for (const event of upstream) controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
          controller.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } }), tick, observe, dispatched, streamResponseLimit(limited), respond)).doStream(call),
  });
  const wire = await new Response(result.body).text();
  expect(wire).toContain('model.call_failed');
  expect(wire).not.toContain('overflow');
  // The reported input and the output received before the cut, provisionally.
  const [settlement] = deps.settle.mock.calls[0]! as unknown as [{ actual_usd: number; usage: Record<string, number> }];
  expect(settlement).toMatchObject({ reservation_id: 'fixture', usage_pending: true,
    usage: { input_tokens: 100, cached_tokens: 0, cache_write_tokens: 0 } });
  expect(settlement.actual_usd).toBeCloseTo((100 * 2 + settlement.usage.output_tokens! * 10) / 1_000_000, 9);
});

it.each([
  ['output without input', { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined }, { total: 10 }],
  ['input without output', { total: 4000, noCache: 4000, cacheRead: 0, cacheWrite: 0 }, { total: undefined }],
  ['an explicit zero output', { total: 4000, noCache: 4000, cacheRead: 0, cacheWrite: 0 }, { total: 0 }],
] as const)('does not charge a finished call reporting %s as complete', async (name, inputTokens, outputTokens) => {
  const deps = defaults();
  const request = { prompt: [{ role: 'system' as const, content: 'fixture' }], maxOutputTokens: 100 };
  const result = await streamModel({ profile: profile.model, capability: 'cap', request }, profile, {
    ...deps,
    async invoke() {
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ ...finish, usage: { inputTokens, outputTokens: { ...outputTokens, text: undefined, reasoning: undefined } } });
        controller.close();
      } }) };
    },
  });
  await new Response(result.body).text();
  const [settlement] = deps.settle.mock.calls[0]! as unknown as [{ actual_usd: number; usage_pending?: boolean }];
  if (name === 'an explicit zero output') {
    // Zero is a measurement, not absent telemetry.
    expect(settlement).toEqual(expect.objectContaining({ actual_usd: 0.008 }));
    expect(settlement).not.toHaveProperty('usage_pending');
    return;
  }
  expect(settlement.usage_pending).toBe(true);
  // The missing side is filled in conservatively: worst-case input, or the call's whole output allowance.
  expect(settlement.actual_usd).toBeCloseTo(name === 'output without input'
    ? 10 * 10 / 1_000_000 + reservationInput(profile, request) : 0.008 + 100 * 10 / 1_000_000, 9);
});

it('settles only measured usage when a 503 is followed by success', async () => {
  const deps = defaults();
  const invoke = vi.fn().mockRejectedValueOnce({ statusCode: 503, responseHeaders: { 'retry-after': '0.01' } });
  const result = await streamModel({ profile: profile.model, capability: 'cap', attemptLimit: 2,
    request: { prompt: [{ role: 'system', content: 'fixture' }], maxOutputTokens: 100 } }, profile, {
    ...deps, async invoke(call, activity, observe, dispatch) {
      dispatch();
      await invoke(call, activity);
      observe(profile.model, {
        inputTokens: { total: 1000, noCache: 1000, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: 10, text: 10, reasoning: undefined },
      });
      return { stream: new ReadableStream({ start(controller) {
        controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: {
          inputTokens: { total: 1000, noCache: 1000, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 10, text: 10, reasoning: undefined },
        } });
        controller.close();
      } }) };
    },
  });
  await new Response(result.body).text();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(deps.settle).toHaveBeenCalledWith({
    reservation_id: 'fixture', actual_usd: 0.0021,
    usage: { input_tokens: 1000, output_tokens: 10, cached_tokens: 0, cache_write_tokens: 0 },
  });
});

it.each(['claude-haiku-5-5@20261001', 'publishers/anthropic/models/claude-haiku-5-5@20261001'])(
  'prices long-context Vertex Haiku requests with model ID %s', async (id) => {
    const { modelCachePricing } = await import('@runbook/runner-shared/model-pricing');
    const { modelCost, estimateWorstCase } = await import('../src/model/pricing.ts');
    const rates = { inputUsdPerMillion: 1.1, outputUsdPerMillion: 5.5, ...modelCachePricing('vertex', id, 1.1) };
    expect(modelCost(rates, 150_000, 1000)).toBeCloseTo(0.8525);
    // 600,000 ASCII characters estimate 200,000 tokens (plus 1,024 of framing): above 100K, so 5x.
    expect(estimateWorstCase(rates, { prompt: 'x'.repeat(600_000), max_tokens: 1000 })).toBeCloseTo(2.238764);
  },
);

it.each(['claude-sonnet-5-6', 'claude-opus-5-6@20261210'])('rejects forced tool use and disabled thinking for %s', (model) => {
  const request = { prompt: [{ role: 'system' as const, content: 'fixture' }], maxOutputTokens: 100 };
  for (const toolChoice of [{ type: 'required' } as const, { type: 'tool', toolName: 'read' } as const]) {
    expect(() => validateCall({ ...profile, model }, { ...request, toolChoice })).toThrow('option');
  }
  expect(() => validateCall({ ...profile, model }, { ...request,
    providerOptions: { anthropic: { thinking: { type: 'disabled' } } } })).toThrow('option');
});
