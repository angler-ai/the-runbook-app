import { expect, test } from 'vitest';
import { bindingHash } from '@runbook/runner-shared/binding';
import { parseRequestPolicy } from '@runbook/runner-shared/request-policy';
import { RequestPolicies } from '../src/egress/request-policy.ts';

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
