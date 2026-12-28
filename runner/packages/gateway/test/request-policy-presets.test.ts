import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { parseRequestPolicy } from '@runbook/runner-shared/request-policy';
import {
  bigQueryQueryPolicy, gitHubIssueCommentPolicy, REQUEST_POLICY_PRESETS, requestPolicyPreset, slackThreadReplyPolicy,
} from '@runbook/runner-shared/request-policy-presets';
import { receiptFromResponse, RequestPolicies } from '../src/egress/request-policy.ts';

function call(host: string, method: string, target: string, body?: unknown) {
  return { host, method, target, headers: new Headers(body === undefined ? {} : { 'content-type': 'application/json' }),
    body: Buffer.from(body === undefined ? '' : JSON.stringify(body)) };
}
const rendered = (prepared: { body: Buffer }) => JSON.parse(prepared.body.toString()) as Record<string, unknown>;

test('BigQuery read preset maps caller parameters into named query parameters under the byte cap', () => {
  const policy = bigQueryQueryPolicy({ project: 'acme-prd', location: 'us-central1', max_bytes_billed: '10737418240',
    labels: { service: 'alerts' } });
  const policies = new RequestPolicies();
  const submit = policies.prepare('bq', policy, call('bigquery.googleapis.com', 'POST', '/bigquery/v2/projects/acme-prd/queries', {
    query: 'SELECT * FROM t WHERE k = @k AND n > @n', max_results: 10,
    query_parameters: [{ name: 'k', type: 'STRING', value: 'a' }, { name: 'n', type: 'INT64', value: '3' }],
  }));
  expect(submit.route.effect).toBe('read');
  expect(rendered(submit)).toEqual({
    query: 'SELECT * FROM t WHERE k = @k AND n > @n', useLegacySql: false, location: 'us-central1', parameterMode: 'NAMED',
    queryParameters: [
      { name: 'k', parameterType: { type: 'STRING' }, parameterValue: { value: 'a' } },
      { name: 'n', parameterType: { type: 'INT64' }, parameterValue: { value: '3' } },
    ],
    timeoutMs: 10000, maxResults: 10, maximumBytesBilled: '10737418240', labels: { service: 'alerts' },
  });
  submit.observe(Buffer.from('{"jobReference":{"jobId":"job_1"}}'));
  expect(policies.prepare('bq', policy, call('bigquery.googleapis.com', 'GET',
    '/bigquery/v2/projects/acme-prd/queries/job_1?location=us-central1&maxResults=5&timeoutMs=10000')).route.id).toBe('results');
  for (const body of [
    { query: 'SELECT 1', max_results: 10, query_parameters: [{ name: 'k', type: 'STRUCT', value: 'a' }] },
    { query: 'SELECT 1', max_results: 10, query_parameters: Array.from({ length: 17 }, (_, i) => ({ name: `p${i}`, type: 'STRING', value: '' })) },
    { query: 'SELECT 1', max_results: 10, query_parameters: [], maximumBytesBilled: '99999999999' },
  ]) {
    expect(() => policies.prepare('bq', policy, call('bigquery.googleapis.com', 'POST', '/bigquery/v2/projects/acme-prd/queries', body)))
      .toThrow('egress denied');
  }
});

test('BigQuery write preset fixes the statement and records the job with its affected-row count', () => {
  expect(() => bigQueryQueryPolicy({ project: 'p', location: 'US', max_bytes_billed: '1024', effect: 'write' })).toThrow('reviewed query');
  const query = 'UPDATE d.t SET seen = TRUE WHERE k = @k';
  const policy = bigQueryQueryPolicy({ project: 'p', location: 'US', max_bytes_billed: '1024', effect: 'write', query });
  const target = '/bigquery/v2/projects/p/queries';
  const submit = new RequestPolicies().prepare('bq', policy, call('bigquery.googleapis.com', 'POST', target, {
    query_parameters: [{ name: 'k', type: 'STRING', value: 'a' }],
  }));
  expect(submit.route.effect).toBe('write');
  expect(rendered(submit).query).toBe(query);
  expect(() => new RequestPolicies().prepare('bq', policy, call('bigquery.googleapis.com', 'POST', target, {
    query: 'DELETE FROM d.t WHERE TRUE', query_parameters: [],
  }))).toThrow('egress denied');
  expect(receiptFromResponse(submit.route.receipt!, 200, Buffer.from(JSON.stringify({
    jobReference: { projectId: 'p', location: 'US', jobId: 'job_9' }, jobComplete: true, numDmlAffectedRows: '0',
  })))).toEqual({ provider_ref: 'p:US:job_9', affected_rows: '0' });
});

test('Slack reply preset restricts channels and renders caller blocks only as plain sections, context, headers and dividers', () => {
  const policy = slackThreadReplyPolicy({ channels: ['C0123ABCD'], max_blocks: 4 });
  const reply = (channel: string, blocks: unknown[]) => new RequestPolicies().prepare('slack', policy, call('slack.com', 'POST',
    '/api/chat.postMessage', { channel, text: 'Analysis', thread_ts: '1700000000.000100', reply_broadcast: true, blocks }));
  expect(rendered(reply('C0123ABCD', [{ type: 'header', text: 'Analysis' }, { type: 'divider', text: '' },
    { type: 'section', text: '*Summary* ok' }, { type: 'context', text: 'auto-generated' }]))).toEqual({
    channel: 'C0123ABCD', text: 'Analysis', thread_ts: '1700000000.000100', reply_broadcast: true,
    unfurl_links: false, unfurl_media: false,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: 'Analysis' } },
      { type: 'divider' },
      { type: 'section', text: { type: 'mrkdwn', text: '*Summary* ok' } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: 'auto-generated' }] },
    ],
  });
  expect(() => reply('C9999', [])).toThrow('egress denied');
  expect(() => reply('C0123ABCD', [{ type: 'actions', text: '' }])).toThrow('egress denied');
  expect(() => slackThreadReplyPolicy({ max_blocks: 51 })).toThrow('50 blocks');
  const plain = requestPolicyPreset('slack-post-message', {});
  expect(plain.routes[0]!.parameters).not.toHaveProperty('blocks');
});

test('GitHub preset posts one comment body to an issue in the reviewed repository', () => {
  const policy = gitHubIssueCommentPolicy({ owner: 'acme', repo: 'ops' });
  const comment = new RequestPolicies().prepare('gh', policy, call('api.github.com', 'POST', '/repos/acme/ops/issues/42/comments', { body: 'Done' }));
  expect(rendered(comment)).toEqual({ body: 'Done' });
  expect(() => new RequestPolicies().prepare('gh', policy, call('api.github.com', 'POST', '/repos/acme/other/issues/42/comments', { body: 'x' })))
    .toThrow('egress denied');
  expect(() => new RequestPolicies().prepare('gh', policy, call('api.github.com', 'POST', '/repos/acme/ops/issues/0/comments', { body: 'x' })))
    .toThrow('egress denied');
  expect(() => gitHubIssueCommentPolicy({ owner: 'acme/x', repo: 'ops' })).toThrow('invalid owner');
  expect(receiptFromResponse(comment.route.receipt!, 201, Buffer.from('{"id":1,"html_url":"https://github.com/acme/ops/issues/42#issuecomment-1"}')))
    .toEqual({ provider_ref: 'https://github.com/acme/ops/issues/42#issuecomment-1' });
});

test('every preset in the docs matches what its builder generates', async () => {
  const page = await readFile(new URL('../../../../site/src/content/docs/runner/request-policy-presets.mdx', import.meta.url), 'utf8');
  const documented = [...page.matchAll(/\{\/\* preset: ([a-z-]+) (\{.*?\}) \*\/\}\n+```json\n([\s\S]*?)\n```/g)];
  expect(new Set(documented.map(([, name]) => name))).toEqual(new Set(Object.keys(REQUEST_POLICY_PRESETS)));
  for (const [, name, options, json] of documented) {
    const policy = JSON.parse(json!) as unknown;
    expect(policy, name).toEqual(requestPolicyPreset(name!, JSON.parse(options!)));
    expect(parseRequestPolicy(policy)).toEqual(policy);
  }
});

test('PagerDuty permits only bounded Events v2 actions and never omits the credential slot', () => {
  const policy = requestPolicyPreset('pagerduty', {});
  const route = policy.routes[0]!;
  const render = (extra: object) => rendered(new RequestPolicies().prepare('pd', policy,
    call('events.pagerduty.com', 'POST', '/v2/enqueue', { event_action: 'resolve', dedup_key: 'a',
      summary: '', source: '', severity: 'info', links: [], details: [], ...extra })));
  expect(render({})).toEqual({ event_action: 'resolve', dedup_key: 'a', routing_key: { $credential: true } });
  for (const invalid of [{ routing_key: 'caller' }, { event_action: 'acknowledge' }, { dedup_key: 'é'.repeat(128) },
    { severity: 'high' }, { details: Array(9).fill({ name: 'a', value: 'b' }) }])
    expect(() => render(invalid)).toThrow('egress denied');
  for (const omit_when of [
    { parameter: 'summary', equals: 'resolve', fields: ['payload'] },
    { parameter: 'event_action', equals: 'other', fields: ['payload'] },
    { parameter: 'event_action', equals: 'resolve', fields: ['missing'] },
    { parameter: 'event_action', equals: 'resolve', fields: ['routing_key'] },
  ]) expect(() => parseRequestPolicy({ ...policy, routes: [{ ...route, omit_when }] })).toThrow();
});
