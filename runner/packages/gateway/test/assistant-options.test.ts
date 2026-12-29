import { expect, it } from 'vitest';
import type { LanguageModelV4Message, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { vertexBinding } from '@runbook/runner-shared/vertex-binding';
import { assistantModelCall } from '../src/model/assistant.ts';
import { providerModel } from '../src/model/providers.ts';
import { streamModel } from '../src/model/stream.ts';
import { observeProviderFetch, streamResponseLimit } from '../src/model/stream-fetch.ts';

const base = {
  name: 'deep',
  model: 'claude-opus-5-6',
  effort: 'low',
  provider: 'anthropic',
  credentialId: 'fixture',
  endpoint: 'https://example.test',
  maxOutputTokens: 4096,
  inputUsdPerMillion: 4,
  outputUsdPerMillion: 20,
} as const;
const prompt = (): LanguageModelV4Message[] => [
  { role: 'system', content: 'Instructions' },
  { role: 'system', content: 'Stable system prefix' },
  { role: 'user', content: [{ type: 'text', text: 'Start' }] },
];
const request = { prompt: prompt(), maxOutputTokens: 2048 };

function reply(model: string, i: number, usage = {}) {
  const blocks = [
    {
      type: 'message_start',
      message: {
        id: 'msg_' + i,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 0, ...usage },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'thought ' + i } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'signature-' + i } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'toolu_' + i, name: 'view', input: {} },
    },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 40 } },
    { type: 'message_stop' },
  ];
  return new Response(blocks.map((block) => 'data: ' + JSON.stringify(block) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

it.each([
  ['anthropic', 'claude-opus-5-6'],
  ['vertex', 'claude-opus-5-6@20261210'],
  ['anthropic', 'claude-sonnet-5-6'],
  ['vertex', 'claude-sonnet-5-6'],
] as const)('uses the %s %s profile across tool calls and conversation turns', async (provider, model) => {
  const binding = vertexBinding(provider, 'fixture-project', 'global');
  const profile = { ...base, provider, model, ...(binding && { vertexBinding: binding, endpoint: binding.endpoint }) };
  for (const toolChoice of [{ type: 'required' }, { type: 'tool', toolName: 'view' }] as const) {
    expect(() => assistantModelCall(profile, { ...request, toolChoice })).toThrow('option');
  }
  const history = prompt();
  const cache = { type: 'ephemeral', ttl: '1h' };
  let prefix: unknown;
  for (let i = 0; i < 4; i++) {
    if (i === 3)
      history.push(
        { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
        { role: 'user', content: [{ type: 'text', text: 'Next turn' }] },
      );
    const { request: call, effort } = assistantModelCall(profile, {
      ...request,
      prompt: history,
      tools: [{ type: 'function', name: 'view', inputSchema: { type: 'object' } }],
      providerOptions: { anthropic: { effort: 'high', thinking: { type: 'disabled' } } },
    });
    expect(effort).toBe('low');
    const result = await streamModel({ request: call, attemptLimit: 1 }, profile, {
      assistant: { callId: 'fixture', release() {} },
      availableMs: 5000,
      signal: new AbortController().signal,
      secrets: [],
      async reserve() {
        return { reservation_id: 'fixture', amount_usd: 1 };
      },
      async settle() {},
      finished() {},
      invoke: (options) =>
        providerModel(profile, { api_key: 'fixture', access_token: 'fixture' }, () => async (url, init) => {
          if (binding) expect(String(url)).toBe(binding.endpoint + '/' + model + ':streamRawPredict');
          const beta = new Headers(init?.headers).get('anthropic-beta');
          expect(beta).toContain('thinking-display-updates-2026-08-18');
          expect(beta).toContain('thinking-binding-controls-2026-08-01');
          expect(beta).toContain('context-management-2025-06-27');
          const body = JSON.parse(String(init?.body));
          expect(body).toMatchObject({
            thinking: { type: 'adaptive', display: 'updates', block_binding: { prefix_mismatch_behavior: 'drop_block' } },
            output_config: { effort: 'low' },
          });
          expect(body.tool_choice?.type ?? 'auto').toBe('auto');
          expect(body.system.at(-1)).toMatchObject({ text: 'Stable system prefix', cache_control: cache });
          expect(body.tools[0].name).toBe('view');
          const current = [body.tools, body.system];
          prefix ??= current;
          expect(current).toEqual(prefix);
          const blocks = body.messages.flatMap((message: { content: unknown[] }) => message.content);
          expect(blocks).toContainEqual({
            type: 'text',
            text: i === 3 ? 'Next turn' : 'Start',
            cache_control: { type: 'ephemeral', ttl: '5m' },
          });
          expect(JSON.stringify(body).match(/"cache_control":/g)).toHaveLength(2 + Math.min(i, 2));
          for (let j = 0; j < i; j++) {
            expect(blocks).toContainEqual({ type: 'thinking', thinking: 'thought ' + j, signature: 'signature-' + j });
            expect(blocks).toContainEqual({
              type: 'tool_result',
              tool_use_id: 'toolu_' + j,
              content: 'ok',
              ...(j >= i - 2 && { cache_control: { type: 'ephemeral', ttl: '5m' } }),
            });
          }
          return reply(model, i);
        }).doStream(options),
    });
    const text = await new Response(result.body).text();
    const parts = text
      .split('\n\n')
      .filter((frame) => frame.startsWith('event: part'))
      .map((frame): LanguageModelV4StreamPart => JSON.parse(frame.split('data: ')[1]!));
    const thought = parts.filter((part) => part.type === 'reasoning-delta');
    const tool = parts.find((part) => part.type === 'tool-call');
    expect(tool?.toolCallId).toBe('toolu_' + i);
    history.push(
      {
        role: 'assistant',
        content: [
          {
            type: 'reasoning',
            text: thought.map((part) => part.delta).join(''),
            providerOptions: thought.at(-1)?.providerMetadata,
          },
          { type: 'tool-call', toolCallId: tool!.toolCallId, toolName: tool!.toolName, input: JSON.parse(tool!.input) },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: tool!.toolCallId,
            toolName: tool!.toolName,
            output: { type: 'text', value: 'ok' },
          },
        ],
      },
    );
  }
  expect(JSON.stringify(history)).not.toContain('cacheControl');
});

it('allows only priced explicit Claude fallbacks and recognized betas', () => {
  const model = 'claude-sonnet-5-6';
  const profile = { ...base, servedPrices: [{ ...base, model }] };
  const call = (anthropic: Record<string, string | string[] | { model: string }[]>) =>
    assistantModelCall(profile, { ...request, providerOptions: { anthropic } });
  expect(call({ fallbacks: [{ model }] }).request.providerOptions?.anthropic?.fallbacks).toEqual([{ model }]);
  expect(() => call({ fallbacks: 'default' })).toThrow('option');
  expect(() => call({ fallbacks: [{ model: 'unknown' }] })).toThrow('option');
  expect(() => call({ anthropicBeta: ['unknown'] })).toThrow('option');
});

it('uses Gemini profile thinking even when the caller supplies the Vertex alias', () => {
  const profile = { ...base, provider: 'vertex-gemini' as const, model: 'gemini-4-hydrogen', effort: undefined };
  const call = assistantModelCall(profile, {
    ...request,
    providerOptions: { vertex: { thinkingConfig: { thinkingLevel: 'low' } } },
  });
  expect(call.effort).toBe('high');
  expect(call.request.providerOptions).toEqual({ googleVertex: { thinkingConfig: { thinkingLevel: 'high' } } });
  expect(call.request.prompt).toEqual(request.prompt);
  expect(assistantModelCall({ ...base, provider: 'openai-compatible' }, request).effort).toBeUndefined();
});

it.each(['empty', 'reasoning', 'max_tokens'])(
  'settles a %s Claude response and preserves its finish reason',
  async (kind) => {
    const limited = kind === 'max_tokens';
    const reason = limited ? 'max_tokens' : 'end_turn';
    const count = limited ? 32_000 : kind === 'empty' ? 0 : 10;
    const events: unknown[] = [
      {
        type: 'message_start',
        message: {
          id: 'msg_end',
          type: 'message',
          role: 'assistant',
          model: base.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 0 },
        },
      },
    ];
    if (kind === 'reasoning') {
      events.push(
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'reasoning' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'fixture-signature' } },
        { type: 'content_block_stop', index: 0 },
      );
    }
    if (limited) {
      events.push({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      for (let i = 0; i < count; i++)
        events.push({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'word' } });
      events.push({ type: 'content_block_stop', index: 0 });
    }
    events.push(
      { type: 'message_delta', delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: count } },
      { type: 'message_stop' },
    );
    const profile = { ...base, maxOutputTokens: 32_000 };
    const call = assistantModelCall(profile, { ...request, maxOutputTokens: 32_000 });
    let charge: unknown;
    const result = await streamModel({ request: call.request, attemptLimit: 1 }, profile, {
      assistant: { callId: 'fixture', release() {} },
      availableMs: 600_000,
      signal: new AbortController().signal,
      secrets: [],
      async reserve() {
        return { reservation_id: 'fixture', amount_usd: 1 };
      },
      async settle(input) {
        charge = input;
        return {
          call_id: 'fixture',
          provider: profile.provider,
          model: profile.model,
          cost_usd: input.actual_usd,
          final: !input.usage_pending,
          input_tokens: 100,
          output_tokens: count,
          cached_tokens: 0,
        };
      },
      finished() {},
      invoke: (options, tick, observe, dispatched) =>
        providerModel(profile, { api_key: 'fixture' }, () =>
          observeProviderFetch(
            async () =>
              new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
                headers: { 'content-type': 'text/event-stream' },
              }),
            tick,
            observe,
            dispatched,
            streamResponseLimit(profile),
          ),
        ).doStream(options),
    });
    const text = await new Response(result.body).text();
    expect(Buffer.byteLength(text)).toBeLessThan(8 * 1024 * 1024);
    const frames = text.trim().split('\n\n');
    expect(JSON.parse(frames.at(-2)!.split('data: ')[1]!)).toMatchObject({
      type: 'finish',
      finishReason: { unified: limited ? 'length' : 'stop', raw: reason },
    });
    expect(frames.at(-1)).toContain('event: done');
    expect(frames.at(-1)).toContain('"final":true');
    expect(charge).toMatchObject({
      usage: { input_tokens: 100, output_tokens: count },
      actual_usd: expect.closeTo((400 + count * 20) / 1e6, 8),
    });
  },
  15_000,
);

it('only enables thinking binding controls on models with prefix checks', () => {
  for (const id of [
    'fable-5-1',
    'fable-5-2',
    'mythos-5-1',
    'mythos-5-2',
    'haiku-5-5',
    'sonnet-5-5',
    'opus-5-5',
    'opus-5-6',
    'sonnet-5-6',
  ]) {
    const call = assistantModelCall({ ...base, model: 'claude-' + id }, request);
    expect(call.request.providerOptions?.anthropic?.thinking).toMatchObject({
      blockBinding: { prefixMismatchBehavior: 'drop_block' },
    });
  }
  for (const id of ['fable-5', 'mythos-5', 'opus-5', 'sonnet-5', 'opus-4-8', 'sonnet-4-6', 'opus-5-7']) {
    const call = assistantModelCall({ ...base, model: 'claude-' + id }, request);
    expect(JSON.stringify(call.request)).not.toContain('blockBinding');
  }
});

it.each([
  ['anthropic', 'complete', 8],
  ['vertex', 'complete', 8],
  ['vertex', 'interrupted', 8],
  ['anthropic', 'missing', 8],
  ['anthropic', 'inconsistent', 8],
  ['anthropic', 'preset', 5],
  ['anthropic', 'override', 9],
] as const)(
  'prices %s %s cache writes using the provider lifetime counters',
  async (provider, mode, cacheWriteUsdPerMillion) => {
    const binding = vertexBinding(provider, 'fixture-project', 'global');
    const profile = {
      ...base,
      provider,
      cacheWriteUsdPerMillion,
      cacheReadUsdPerMillion: 0.2,
      ...(binding && { vertexBinding: binding, endpoint: binding.endpoint }),
    };
    const call = assistantModelCall(profile, request);
    let charge: unknown;
    const result = await streamModel({ request: call.request, attemptLimit: 1 }, profile, {
      assistant: { callId: 'fixture', release() {} },
      availableMs: 5000,
      signal: new AbortController().signal,
      secrets: [],
      cacheWarm: false,
      async reserve() {
        return { reservation_id: 'fixture', amount_usd: 1 };
      },
      async settle(input) {
        charge = input;
      },
      finished() {},
      invoke: (options, tick, observe, dispatched) =>
        providerModel(profile, { api_key: 'fixture', access_token: 'fixture' }, () =>
          observeProviderFetch(
            async () => {
              const response = reply(base.model, 0, {
                cache_read_input_tokens: 500,
                cache_creation_input_tokens: 3000,
                cache_creation:
                  mode === 'missing'
                    ? undefined
                    : {
                        ephemeral_5m_input_tokens: 1000,
                        ephemeral_1h_input_tokens: mode === 'inconsistent' ? 1999 : 2000,
                      },
              });
              if (mode !== 'interrupted') return response;
              return new Response((await response.text()).split('\n\n')[0] + '\n\n', { headers: response.headers });
            },
            tick,
            observe,
            dispatched,
          ),
        ).doStream(options),
    });
    await new Response(result.body).text();
    const unknown = mode === 'missing' || mode === 'inconsistent';
    const writes = unknown ? 3000 * 8 : 1000 * 5 + 2000 * (mode === 'override' ? 9 : 8);
    expect(charge).toMatchObject({
      usage: { input_tokens: 3600, cache_write_tokens: 3000, cached_tokens: 500 },
      actual_usd: expect.closeTo((100 * 4 + 500 * 0.2 + writes + (mode === 'interrupted' ? 0 : 40 * 20)) / 1e6, 9),
    });
    expect(Boolean((charge as { usage_pending?: boolean }).usage_pending)).toBe(unknown || mode === 'interrupted');
  },
);

it.each([
  ['vertex', 'prompt is too long: 1100000 tokens > 1000000 maximum'],
  ['vertex-gemini', 'The input token count (1049999) exceeds the maximum number of tokens allowed (1048576).'],
] as const)('reports a safe context length refusal on %s and settles at zero', async (provider, message) => {
  const binding = vertexBinding(provider, 'fixture-project', 'global')!;
  const model = provider === 'vertex' ? base.model : 'gemini-4-hydrogen';
  const profile = { ...base, model, provider, vertexBinding: binding, endpoint: binding.endpoint };
  const error = provider === 'vertex'
    ? { type: 'error', error: { type: 'invalid_request_error', message } }
    : { error: { code: 400, status: 'INVALID_ARGUMENT', message } };
  let charge: unknown;
  const result = await streamModel({ request: assistantModelCall(profile, request).request, attemptLimit: 1 }, profile, {
    assistant: { callId: 'fixture', release() {} },
    availableMs: 5000, signal: new AbortController().signal, secrets: [],
    async reserve() { return { reservation_id: 'fixture', amount_usd: 1 }; },
    async settle(input) { charge = input; },
    finished() {},
    invoke: (options, tick, observe, dispatched, respond) =>
      providerModel(profile, { access_token: 'fixture' }, () =>
        observeProviderFetch(async () => Response.json(error, { status: 400 }), tick, observe, dispatched, undefined, respond),
      ).doStream(options),
  });
  const text = await new Response(result.body).text();
  expect(text).not.toContain(message);
  expect(JSON.parse(text.split('event: error\ndata: ')[1]!)).toEqual({
    code: 'assistant.context_length', message: 'The prompt exceeds the model context limit.',
  });
  expect(charge).toMatchObject({ actual_usd: 0, usage: {} });
  expect(charge).not.toHaveProperty('usage_pending');
});
