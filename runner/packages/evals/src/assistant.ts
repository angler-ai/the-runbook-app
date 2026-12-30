// Started and stopped by the Rust assistant eval. Bind only to loopback.
// The caller sends a per-process capability, never a production assertion.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { assistantModelCall } from '@runbook/runner-gateway/model/assistant';
import { streamModel } from '@runbook/runner-gateway/model/stream';
import { providerModel } from '@runbook/runner-gateway/model/providers';
import { observeProviderFetch, streamResponseLimit } from '@runbook/runner-gateway/model/stream-fetch';
import { modelLimits } from '@runbook/runner-shared/model-pricing';
import { vertexBinding } from '@runbook/runner-shared/vertex-binding';
import {
  ASSISTANT_STREAM, ASSISTANT_CHECK, ASSISTANT_MAX_BYTES, CALL_ID,
  type AssistantRequest, type AssistantCall,
} from '@runbook/runner-shared/contracts/assistant';
import { accessToken, reportErrors } from './assistant-vertex.ts';
import { Budget } from './assistant-budget.ts';
import { fixtureStream, type Fixture } from './assistant-fixture.ts';
import { profileFor } from './spend.ts';

const mode = process.env.ASSISTANT_EVAL_MODE;
const key = process.env.ASSISTANT_EVAL_KEY;
const fake = mode === 'fake-vertex';
if (!key || (!fake && mode !== 'vertex')) throw new Error('Start from the Rust harness');
const project = fake ? 'fixture-project' : process.env.ASSISTANT_EVAL_VERTEX_PROJECT;
const binding = vertexBinding('vertex', project, 'global');
if (!binding) throw new Error('Set ASSISTANT_EVAL_VERTEX_PROJECT');
const budget = new Budget(Number(process.env.ASSISTANT_EVAL_MAX_USD));
// Conversations use p and page summaries use s, both at low effort.
function lowEffort(name: string, expected: string) {
  const row = profileFor(name, { project: binding!.project_id, location: binding!.region });
  if (row.model !== expected) throw new Error('Check the ' + name + ' profile pricing');
  const limits = modelLimits(row.provider, row.model);
  return { limits, profile: {
    ...row, name, effort: 'low' as const, vertexBinding: binding,
    maxOutputTokens: limits.max_output_tokens ?? Number.MAX_SAFE_INTEGER,
  } };
}
const profiles = new Map([
  ['p', lowEffort('deep', 'claude-opus-5-6')],
  ['s', lowEffort('cheap', 'claude-haiku-5-5')],
]);
const calls = new Map<string, AssistantCall>();

const server = createServer(async (req, res) => {
  function json(status: number, payload: unknown) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }
  try {
    if (req.headers.authorization !== 'Bearer ' + key) return json(403, {});
    const id = req.url?.match(/^\/runner\/v1\/assistant\/calls\/([^/]+)$/)?.[1];
    if (req.method === 'GET' && id) return json(calls.has(id) ? 200 : 404, calls.get(id) ?? {});
    if (req.method !== 'POST') return json(404, {});
    const buffers: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > ASSISTANT_MAX_BYTES) return json(413, {});
      buffers.push(chunk);
    }
    const raw = Buffer.concat(buffers).toString();
    if (fake && req.url === '/vertex') {
      const wire = JSON.parse(raw);
      let body;
      try {
        body = fixtureStream(wire.model, wire.fixture, wire.request);
      } catch (error) {
        const message = error instanceof Error && error.message === 'Invalid thinking prefix'
          ? error.message : 'Invalid fixture request';
        process.stderr.write(message + '\n');
        return json(400, { type: 'error', error: { type: 'invalid_request_error', message } });
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(body);
    }
    const input = JSON.parse(raw) as AssistantRequest & { fixture?: Fixture };
    const selected = profiles.get(input.profile_id);
    if (!selected) return json(403, {});
    const { profile, limits } = selected;
    const { model, provider, effort } = profile;
    const token = fake ? 'fake-vertex-access-token' : await accessToken(process.env);
    if (!token) return json(503, {});
    if (req.url === ASSISTANT_CHECK) return json(200, { ok: true, model, provider, effort, ...limits });
    const callId = input.call_id;
    if (req.url !== ASSISTANT_STREAM || !CALL_ID.test(callId) || calls.has(callId)) return json(400, {});
    // This applies nativeModelSettings, validateCall and cachedPrompt exactly as in the gateway.
    const call = assistantModelCall(profile, input.request);
    const abort = new AbortController();
    res.on('close', () => abort.abort());
    const stream = await streamModel({ request: call.request, attemptLimit: 1 }, profile, {
      assistant: { callId, effort: call.effort, release() {} },
      availableMs: 600_000, cacheWarm: false, signal: abort.signal, secrets: [token],
      async reserve(hold) {
        const reservation = budget.reserve(callId, hold.concurrent_upper_usd!);
        calls.set(callId, { call_id: callId, model, provider, effort, ...limits, input_tokens: 0, output_tokens: 0,
          cached_tokens: 0, cost_usd: reservation.amount_usd, status: 'reserved', final: false });
        return reservation;
      },
      async settle(charge) {
        budget.settle(callId, charge.actual_usd, !!charge.usage_pending);
        const done = {
          call_id: callId, model: charge.served_model ?? model, provider, effort, ...limits,
          input_tokens: charge.usage.input_tokens ?? 0, output_tokens: charge.usage.output_tokens ?? 0,
          cached_tokens: charge.usage.cached_tokens ?? 0, cost_usd: charge.actual_usd, final: !charge.usage_pending,
        };
        calls.set(callId, { ...done, status: 'settled' });
        return done;
      },
      invoke(options, tick, observe, dispatched, respond) {
        const local: typeof fetch = async (url, init) => {
          if (!fake || !input.fixture || String(url) !== profile.endpoint + '/' + model + ':streamRawPredict')
            throw new Error('Invalid fixture request');
          dispatched();
          return fetch(origin + '/vertex', {
            method: 'POST', redirect: 'error', signal: init?.signal, headers: { authorization: 'Bearer ' + key },
            body: JSON.stringify({ model, fixture: input.fixture, request: JSON.parse(String(init?.body)) }),
          });
        };
        return providerModel(profile, { access_token: token }, fetcher => reportErrors(callId, observeProviderFetch(
          fake ? local : fetcher, tick, observe, undefined,
          streamResponseLimit({ ...profile, maxOutputTokens: options.maxOutputTokens! }), respond,
        )), dispatched).doStream(options);
      },
      finished() {},
    });
    res.writeHead(200, stream.headers);
    for await (const chunk of stream.body) res.write(chunk);
    res.end();
  } catch {
    if (!res.headersSent) json(503, { code: 'assistant.model_failed' });
    else res.destroy();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const address = server.address();
if (!address || typeof address === 'string') throw new Error('Loopback unavailable');
const origin = 'http://127.0.0.1:' + address.port;
process.stdout.write(String(address.port) + '\n');
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
