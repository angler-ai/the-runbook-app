import { expect, test } from 'vitest';
import { bindingHash } from '@runbook/runner-shared/binding';
import { parseRequestPolicy } from '@runbook/runner-shared/request-policy';
import { receiptFromResponse, RequestPolicies } from '../src/egress/request-policy.ts';

const policy = { version: 1, max_requests: 4, routes: [
  {
    id: 'query', method: 'POST', path: '/projects/billing/queries', effect: 'read',
    parameters: { group: { type: 'string', max_length: 40 } },
    body: { query: 'SELECT count(*) WHERE group_key = @group', group: { $parameter: 'group' },
      maximumBytesBilled: '1024' },
    ceilings: { '/maximumBytesBilled': '1024' },
    remember: { job: '/jobReference/jobId' },
  },
  { id: 'poll', method: 'GET', path: '/projects/billing/queries/{job}', effect: 'read',
    parameters: { job: { type: 'string', max_length: 128 } }, require_observed: ['job'] },
] };

function request(target: string, body?: string) {
  return { host: 'bigquery.googleapis.com', method: body ? 'POST' : 'GET', target,
    headers: new Headers(body ? { 'content-type': 'application/json' } : {}), body: Buffer.from(body ?? '') };
}

test('renders only the reviewed query and byte cap', () => {
  const policies = new RequestPolicies();
  const call = policies.prepare('query', policy, request('/projects/billing/queries', '{"group":"sales"}'));
  expect(call.route.effect).toBe('read');
  expect(JSON.parse(call.body.toString())).toEqual({
    group: 'sales', maximumBytesBilled: '1024', query: 'SELECT count(*) WHERE group_key = @group',
  });
  for (const body of ['{"group":"sales","query":"DELETE"}', '{"group":"a","gr\\u006fup":"b"}', '{"group":5}']) {
    expect(() => policies.prepare('query', policy, request('/projects/billing/queries', body))).toThrow('egress denied');
  }
  expect(() => policies.prepare('query', policy, request('/projects/billing/jobs', '{"group":"sales"}'))).toThrow('egress denied');
});

test('polling is bound to references observed through the same connection and attempt', () => {
  const policies = new RequestPolicies();
  const poll = request('/projects/billing/queries/job_a');
  expect(() => policies.prepare('query', policy, poll)).toThrow('egress denied');
  const call = policies.prepare('query', policy, request('/projects/billing/queries', '{"group":"sales"}'));
  call.observe(Buffer.from('{"jobReference":{"jobId":"job_a"}}'));
  expect(policies.prepare('query', policy, poll).route.id).toBe('poll');
  expect(() => policies.prepare('other', policy, poll)).toThrow('egress denied');
  expect(() => new RequestPolicies().prepare('query', policy, poll)).toThrow('egress denied');
});


test('accepts max_length 65536 and rejects 65537', () => {
  const draft = (max_length: number) => ({ ...policy, routes: [{
    ...policy.routes[0], parameters: { group: { type: 'string', max_length } },
  }] });
  expect(parseRequestPolicy(draft(65_536))).toEqual(draft(65_536));
  expect(() => parseRequestPolicy(draft(65_537))).toThrow('invalid request_policy');
});

test('preserves the binding fingerprint for an existing v1 policy', () => {
  const request_policy = parseRequestPolicy({ version: 1, max_requests: 1, routes: [{
    id: 'query', method: 'POST', path: '/query', effect: 'read',
    parameters: { query: { type: 'string', max_length: 4096 } },
    body: { query: { $parameter: 'query' } },
  }] });
  const binding = { hosts: ['bigquery.googleapis.com'], header_name: 'authorization',
    header_format: 'Bearer {}', request_policy };
  expect(bindingHash('api-key', binding).toString('hex')).toBe('6a8ffc0c80a81bf26b1dd73b2f589e439692d885e81632b72cadf4c385b88b13');
});

// Request policy v2: bounded arrays, enums, {"$each"} templates and receipt rules.
const slack = { version: 2, max_requests: 2, routes: [{
  id: 'post', method: 'POST', path: '/api/chat.postMessage', effect: 'write',
  parameters: {
    channel: { type: 'string', max_length: 64, enum: ['C1', 'C2'] },
    text: { type: 'string', max_length: 100 },
    blocks: { type: 'array', max_items: 3, items: { type: 'object', properties: {
      type: { type: 'string', max_length: 16, enum: ['section', 'divider'] },
      text: { type: 'string', max_length: 50 },
    } } },
    tags: { type: 'array', max_items: 2, min_items: 1, items: { type: 'integer', min: 0, max: 9 } },
  },
  body: {
    channel: { $parameter: 'channel' }, text: { $parameter: 'text' }, tags: { $parameter: 'tags' },
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'Fixed heading' } },
      { $each: 'blocks', by: 'type', as: {
        section: { type: 'section', text: { type: 'mrkdwn', text: { $item: 'text' } } },
        divider: { type: 'divider' },
      } },
    ],
  },
  receipt: { provider_ref: ['/channel', '/ts'], require: { '/ok': true } },
}] };

function slackRequest(body: unknown) {
  return { host: 'slack.com', method: 'POST', target: '/api/chat.postMessage',
    headers: new Headers({ 'content-type': 'application/json' }), body: Buffer.from(JSON.stringify(body)) };
}

test('v2 renders bounded object arrays through a closed per-variant template, spliced in place', () => {
  const call = new RequestPolicies().prepare('slack', slack, slackRequest({
    channel: 'C1', text: 'fallback', tags: [3],
    blocks: [{ type: 'section', text: 'one' }, { type: 'divider', text: '' }, { type: 'section', text: 'two' }],
  }));
  expect(JSON.parse(call.body.toString())).toEqual({
    channel: 'C1', text: 'fallback', tags: [3],
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'Fixed heading' } },
      { type: 'section', text: { type: 'mrkdwn', text: 'one' } },
      { type: 'divider' },
      { type: 'section', text: { type: 'mrkdwn', text: 'two' } },
    ],
  });
});

test('v2 refuses array values outside their declared shape and bounds', () => {
  const valid = { channel: 'C1', text: 'x', tags: [1], blocks: [] as unknown[] };
  for (const body of [
    { ...valid, channel: 'C3' },
    { ...valid, tags: [] },
    { ...valid, tags: [1, 2, 3] },
    { ...valid, tags: [10] },
    { ...valid, tags: '1' },
    { ...valid, blocks: [{ type: 'image', text: 'x' }] },
    { ...valid, blocks: [{ type: 'section' }] },
    { ...valid, blocks: [{ type: 'section', text: 'x', url: 'https://example.com' }] },
    { ...valid, blocks: [{ type: 'section', text: { nested: true } }] },
    { ...valid, blocks: Array.from({ length: 4 }, () => ({ type: 'divider', text: '' })) },
    { ...valid, blocks: [{ type: 'section', text: 'x'.repeat(51) }] },
  ]) {
    expect(() => new RequestPolicies().prepare('slack', slack, slackRequest(body)), JSON.stringify(body)).toThrow('egress denied');
  }
});

test('v2 grammar is closed: arrays stay out of paths, queries and observed references', () => {
  const route = slack.routes[0]!;
  const draft = (change: Record<string, unknown>) => ({ ...slack, routes: [{ ...route, ...change }] });
  expect(parseRequestPolicy(slack)).toEqual(slack);
  for (const bad of [
    draft({ path: '/api/{tags}' }),
    draft({ query: { t: { $parameter: 'tags' } } }),
    draft({ require_observed: ['tags'] }),
    draft({ effect: 'read' }), // a receipt rule needs a write route
    draft({ receipt: { provider_ref: [] } }),
    draft({ receipt: { provider_ref: ['/a', '/b', '/c', '/d', '/e'] } }),
    draft({ receipt: { provider_ref: ['ts'] } }),
    draft({ receipt: { provider_ref: ['/ts'], require: { '/ok': { nested: true } } } }),
    draft({ receipt: { provider_ref: ['/ts'], extra: true } }),
    draft({ body: { ...route.body, blocks: { $each: 'tags', as: { n: { $item: 'n' } } } } }), // scalar items
    draft({ body: { ...route.body, blocks: { $each: 'blocks', as: { t: { $item: 'missing' } } } } }),
    draft({ body: { ...route.body, blocks: { $each: 'blocks', by: 'type', as: { section: {} } } } }), // a variant missing
    draft({ body: { ...route.body, blocks: { $each: 'blocks', by: 'text', as: {} } } }), // selector without enum
    draft({ body: { ...route.body, extra: { $item: 'text' } } }), // $item outside $each
    draft({ body: { ...route.body, blocks: { $each: 'blocks', as: { $each: 'blocks', as: {} } } } }), // nested iteration
    draft({ parameters: { ...route.parameters, tags: { type: 'array', max_items: 101, items: { type: 'boolean' } } } }),
    draft({ parameters: { ...route.parameters, tags: { type: 'array', max_items: 2, min_items: 3, items: { type: 'boolean' } } } }),
    draft({ parameters: { ...route.parameters, channel: { type: 'string', max_length: 1, enum: ['C1'] } } }),
    draft({ parameters: { ...route.parameters, channel: { type: 'string', max_length: 4, enum: ['C1', 'C1'] } } }),
  ]) {
    expect(() => parseRequestPolicy(bad), JSON.stringify(bad.routes[0])).toThrow('invalid request_policy');
  }
});

test('v1 stays frozen: no v2 fields, and "$each" in a v1 body is literal JSON', () => {
  const v1 = { ...slack, version: 1 };
  expect(() => parseRequestPolicy(v1)).toThrow('invalid request_policy');
  const literal = { version: 1, max_requests: 1, routes: [{
    id: 'push', method: 'POST', path: '/update', effect: 'write',
    parameters: { value: { type: 'string', max_length: 8 } },
    body: { $push: { list: { $each: ['fixed'], value: { $parameter: 'value' } } } },
  }] };
  expect(parseRequestPolicy(literal)).toEqual(literal);
  const call = new RequestPolicies().prepare('mongo', literal, { host: 'data.example.com', method: 'POST', target: '/update',
    headers: new Headers({ 'content-type': 'application/json' }), body: Buffer.from('{"value":"v"}') });
  expect(JSON.parse(call.body.toString())).toEqual({ $push: { list: { $each: ['fixed'], value: 'v' } } });
  for (const field of [{ receipt: { provider_ref: ['/id'] } }]) {
    expect(() => parseRequestPolicy({ ...literal, routes: [{ ...literal.routes[0], ...field }] })).toThrow('invalid request_policy');
  }
});

test('a receipt rule reads the provider reference and affected rows only from a matching 2xx JSON response', () => {
  const rule = { provider_ref: ['/channel', '/ts'], require: { '/ok': true } };
  const reply = (body: unknown, status = 200) => receiptFromResponse(rule, status, Buffer.from(JSON.stringify(body)));
  expect(reply({ ok: true, channel: 'C1', ts: '1700000000.000100' })).toEqual({ provider_ref: 'C1:1700000000.000100' });
  expect(reply({ ok: false, channel: 'C1', ts: '1' })).toBeUndefined();
  expect(reply({ ok: 'true', channel: 'C1', ts: '1' })).toBeUndefined();
  expect(reply({ ok: true, channel: 'C1' })).toBeUndefined();
  expect(reply({ ok: true, channel: 'C1', ts: '' })).toBeUndefined();
  expect(reply({ ok: true, channel: 'C1', ts: { nested: '1' } })).toBeUndefined();
  expect(reply({ ok: true, channel: 'C1', ts: '1' }, 201)).toEqual({ provider_ref: 'C1:1' });
  expect(reply({ ok: true, channel: 'C1', ts: '1' }, 409)).toBeUndefined();
  expect(receiptFromResponse(rule, 200, Buffer.from('not json'))).toBeUndefined();
  expect(reply({ ok: true, channel: 'C1', ts: 'x'.repeat(600) })).toBeUndefined();

  const bigquery = { provider_ref: ['/jobReference/projectId', '/jobReference/jobId'], affected_rows: '/numDmlAffectedRows' };
  const job = { jobReference: { projectId: 'p', jobId: 'job_1' } };
  const read = (body: unknown) => receiptFromResponse(bigquery, 200, Buffer.from(JSON.stringify(body)));
  expect(read({ ...job, numDmlAffectedRows: '0' })).toEqual({ provider_ref: 'p:job_1', affected_rows: '0' });
  expect(read({ ...job, numDmlAffectedRows: 12 })).toEqual({ provider_ref: 'p:job_1', affected_rows: '12' });
  expect(read({ ...job, numDmlAffectedRows: '9223372036854775807' })).toEqual({ provider_ref: 'p:job_1', affected_rows: '9223372036854775807' });
  expect(read(job)).toEqual({ provider_ref: 'p:job_1' });
  expect(read({ ...job, numDmlAffectedRows: '-1' })).toEqual({ provider_ref: 'p:job_1' });
  expect(receiptFromResponse({ provider_ref: ['/id'] }, 201, Buffer.from('{"id":1234567}'))).toEqual({ provider_ref: '1234567' });
});
