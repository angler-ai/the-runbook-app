import { connect } from 'node:net';
import { Readable } from 'node:stream';
import { connect as tls } from 'node:tls';
import type { IncomingMessage } from 'node:http';
import { describe, expect, test, vi } from 'vitest';
import { bindingHash } from '@runbook/runner-shared/binding';
import { AWS_IDENTITY_BODY, AWS_SERVICES, awsDestinations } from '@runbook/runner-shared/aws-services';
import type { GrantClaims, Label } from '@runbook/runner-shared/contracts/core';
import type { GatewayTestResponse } from '@runbook/runner-shared/contracts/internal';
import { EXAMPLE_KEYS, verifyAws, type Verified } from '../test-utils/fake-aws.ts';
import { AwsRefused, prepareAws } from '../src/egress/aws.ts';
import { sandboxListener } from '../src/egress/listener.ts';
import { testConnectionRoute } from '../src/egress/test-connection.ts';
import { MaterialStore } from '../src/material.ts';

const LOGS = 'logs.us-east-1.amazonaws.com';
const STS = 'sts.us-east-1.amazonaws.com';
const SQS = 'sqs.us-east-1.amazonaws.com';
const EC2 = 'ec2.us-east-1.amazonaws.com';
const LAMBDA = 'lambda.us-east-1.amazonaws.com';
const FORM = 'application/x-www-form-urlencoded; charset=utf-8';
const everything = awsDestinations({ regions: ['us-east-1'], services: AWS_SERVICES.map(({ id }) => id) });

interface Call { host: string; target?: string; method?: string; headers?: Record<string, string>; body?: string | Buffer; label?: Label }
const prepare = ({ host, target = '/', method = 'POST', headers = {}, body = '', label = 'destructive' }: Call) =>
  prepareAws(everything, { host, target, method, headers: new Headers(headers), body: Buffer.from(body as string), label });
const json = (host: string, name: string, more: Partial<Call> = {}): Call => ({
  host, body: '{}', ...more, headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': name, ...more.headers },
});
const form = (host: string, body: string, more: Partial<Call> = {}): Call => ({ host, body, ...more, headers: { 'content-type': FORM, ...more.headers } });
const cbor = (host: string, path: string, more: Partial<Call> = {}): Call => ({ host, target: path, body: Buffer.from([0xa0]), ...more,
  headers: { 'content-type': 'application/cbor', 'smithy-protocol': 'rpc-v2-cbor', ...more.headers } });

function refusal(call: Call): string {
  try {
    prepare(call);
  } catch (error) {
    expect(error).toBeInstanceOf(AwsRefused);
    expect((error as AwsRefused).code).toBe('egress.aws_refused');
    return (error as Error).message;
  }
  throw new Error(`allowed: ${JSON.stringify(call)}`);
}

describe('AWS request classification', () => {
  test.each<[string, Call, string, 'read' | 'write']>([
    ['JSON target', json(LOGS, 'Logs_20140328.DescribeLogGroups'), 'logs.DescribeLogGroups', 'read'],
    ['JSON target write', json(LOGS, 'Logs_20140328.PutLogEvents'), 'logs.PutLogEvents', 'write'],
    ['Logs Insights', json(LOGS, 'Logs_20140328.StartQuery'), 'logs.StartQuery', 'read'],
    ['Query in the body', form(EC2, 'Action=DescribeInstances&Version=2016-11-15'), 'ec2.DescribeInstances', 'read'],
    ['Query in the URL', { host: EC2, method: 'GET', target: '/?Version=2016-11-15&Action=DescribeInstances' }, 'ec2.DescribeInstances', 'read'],
    ['Query write', form(EC2, 'Action=TerminateInstances&Version=2016-11-15&InstanceId.1=i-1'), 'ec2.TerminateInstances', 'write'],
    ['RPC v2', cbor('monitoring.us-east-1.amazonaws.com', '/service/GraniteServiceVersion20100801/operation/GetMetricData'), 'cloudwatch.GetMetricData', 'read'],
    ['REST read', { host: LAMBDA, method: 'GET', target: '/2015-03-31/functions/?MaxItems=5' }, 'lambda.GET', 'read'],
    ['REST write', { host: LAMBDA, method: 'DELETE', target: '/2015-03-31/functions/a' }, 'lambda.DELETE', 'write'],
    ['password policy', form('iam.amazonaws.com', 'Action=GetAccountPasswordPolicy&Version=2010-05-08'), 'iam.GetAccountPasswordPolicy', 'read'],
  ])('%s', (_, call, operation, effect) => {
    expect(prepare(call)).toMatchObject({ operation, route: { effect } });
    if (effect === 'read') expect(prepare({ ...call, label: 'read' })).toMatchObject({ operation });
    else expect(refusal({ ...call, label: 'read' })).toContain('read-only');
  });

  test.each<[string, Call]>([
    ['a secret value', json('secretsmanager.us-east-1.amazonaws.com', 'secretsmanager.GetSecretValue')],
    ['several secret values', json('secretsmanager.us-east-1.amazonaws.com', 'secretsmanager.BatchGetSecretValue')],
    ['a registry token', json('api.ecr.us-east-1.amazonaws.com', 'AmazonEC2ContainerRegistry_V20150921.GetAuthorizationToken')],
    ['an instance password', form(EC2, 'Action=GetPasswordData&Version=2016-11-15&InstanceId=i-1')],
    ['an operation nobody knows', json(LOGS, 'Logs_20140328.FrobnicateLogs')],
    ['a verb without a boundary', json(LOGS, 'Logs_20140328.Getaway')],
    ['a REST POST', { host: LAMBDA, target: '/2015-03-31/functions/a/invocations', body: '{}' }],
  ])('a read connection refuses %s', (_, call) => {
    expect(refusal({ ...call, label: 'read' })).toContain('not a known read');
  });

  test('refuses AWS calls that hand out session credentials whatever the label', () => {
    for (const operation of ['GetJobDetails', 'PollForJobs', 'GetThirdPartyJobDetails', 'PollForThirdPartyJobs']) {
      expect(refusal(json('codepipeline.us-east-1.amazonaws.com', `CodePipeline_20150709.${operation}`))).toContain('temporary credentials');
    }
    expect(refusal(json('ssm.us-east-1.amazonaws.com', 'AmazonSSM.GetAccessToken'))).toContain('temporary credentials');
  });

  // Never a success: a fixed STS refusal, or a request that can't be read one way.
  const session = 'Action=GetSessionToken&Version=2011-06-15';
  test.each<[string, Call]>([
    ['POST', form(STS, session)],
    ['GET', { host: STS, method: 'GET', target: `/?${session}` }],
    ['an encoded name', form(STS, 'Action=Get%53essionToken&Version=2011-06-15')],
    ['an encoded key', form(STS, '%41ction=GetSessionToken&Version=2011-06-15')],
    ['a second Action', form(STS, `${AWS_IDENTITY_BODY}&Action=GetSessionToken`)],
    ['a first Action', form(STS, `Action=GetSessionToken&${AWS_IDENTITY_BODY}`)],
    ['an encoded second Action', form(STS, `${AWS_IDENTITY_BODY}&%41ction=GetSessionToken`)],
    ['another case', form(STS, `${AWS_IDENTITY_BODY}&action=GetSessionToken`)],
    ['a padded name', form(STS, `${AWS_IDENTITY_BODY}&Action%20=GetSessionToken`)],
    ['a null byte', form(STS, 'Action=GetCallerIdentity%00GetSessionToken&Version=2011-06-15')],
    ['a semicolon separator', form(STS, `${AWS_IDENTITY_BODY};Action=GetSessionToken`)],
    ['URL and body', form(STS, AWS_IDENTITY_BODY, { target: `/?${session}` })],
    ['URL against an empty POST body', { host: STS, target: `/?${session}` }],
    ['a JSON body', json(STS, 'AWSSecurityTokenServiceV20110615.GetSessionToken')],
    ['a JSON target over a form', form(STS, AWS_IDENTITY_BODY, { headers: { 'x-amz-target': 'AWSSecurityTokenServiceV20110615.GetSessionToken' } })],
    ['RPC v2', cbor(STS, '/service/AWSSecurityTokenServiceV20110615/operation/GetSessionToken')],
    ['a form sent as text', form(STS, session, { headers: { 'content-type': 'text/plain' } })],
    ['multipart', form(STS, session, { headers: { 'content-type': 'multipart/form-data; boundary=x' } })],
    ['PUT', form(STS, session, { method: 'PUT' })],
    ['a gzip body', form(STS, session, { headers: { 'content-encoding': 'gzip' } })],
    ['another path', form(STS, session, { target: '/x' })],
    ['a presigned URL', { host: STS, method: 'GET', target: `/?${session}&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=00` }],
    ...['AssumeRole', 'AssumeRoleWithWebIdentity', 'AssumeRoleWithSAML', 'AssumeRoot', 'GetFederationToken', 'GetWebIdentityToken',
      'GetDelegatedAccessToken', 'GetAccessKeyInfo', 'DecodeAuthorizationMessage']
      .map((action): [string, Call] => [action, form(STS, `Action=${action}&Version=2011-06-15`)]),
  ])('STS gives no session credentials: %s', (_, call) => {
    for (const label of ['read', 'write', 'destructive'] as const) refusal({ ...call, label });
  });

  test('writes the one allowed STS call itself', () => {
    const prepared = prepare(form(STS, `${AWS_IDENTITY_BODY}&Extra=1`));
    expect(prepared).toMatchObject({ method: 'POST', target: '/', operation: 'sts.GetCallerIdentity' });
    expect(prepared.body.toString()).toBe(AWS_IDENTITY_BODY);
    expect(prepare({ host: STS, method: 'GET', target: `/?${AWS_IDENTITY_BODY}` }).body.toString()).toBe(AWS_IDENTITY_BODY);
  });

  test.each<[string, Call]>([
    ['no operation', { host: LOGS, body: '{}', headers: { 'content-type': 'application/x-amz-json-1.1' } }],
    ["another service's target", json(LOGS, 'AmazonSSM.GetParameter')],
    ['a doubled target header', json(LOGS, 'Logs_20140328.DescribeLogGroups, Logs_20140328.DeleteLogGroup')],
    ['a target with a query string', json(LOGS, 'Logs_20140328.DescribeLogGroups', { target: '/?Action=DeleteLogGroup' })],
    ['a target and an RPC path', json(LOGS, 'Logs_20140328.DescribeLogGroups', { target: '/service/Logs_20140328/operation/DeleteLogGroup' })],
    ['a target on GET', json(LOGS, 'Logs_20140328.DescribeLogGroups', { method: 'GET', body: '' })],
    ['a queue path', form(SQS, 'Action=ReceiveMessage&Version=2012-11-05', { target: '/123456789012/queue' })],
    ['two versions', form(EC2, 'Action=DescribeInstances&Version=2016-11-15&Version=2010-01-01')],
    ['a bad escape', form(EC2, 'Action=DescribeInstances&Version=2016-11-15&Name=%zz')],
    ['a dot segment', { host: LAMBDA, method: 'GET', target: '/2015-03-31/functions/../event-source-mappings' }],
    ['an encoded dot segment', { host: LAMBDA, method: 'GET', target: '/2015-03-31/%2e%2e/functions' }],
    ['an empty segment', { host: LAMBDA, method: 'GET', target: '/2015-03-31//functions' }],
    ['a control character', { host: LAMBDA, method: 'GET', target: '/2015-03-31/functions/a%0ab' }],
    ['a GET with a body', { host: LAMBDA, method: 'GET', target: '/2015-03-31/functions', body: '{}' }],
    ['an unusual method', { host: LAMBDA, method: 'TRACE', target: '/' }],
  ])('refuses an ambiguous request: %s', (_, call) => {
    expect(refusal(call)).toContain("couldn't tell");
  });

  test.each<[string, Record<string, string>]>([
    ['a chunk-signed body', { 'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD' }],
    ['an unsigned trailer', { 'x-amz-content-sha256': 'STREAMING-UNSIGNED-PAYLOAD-TRAILER' }],
    ['aws-chunked', { 'content-encoding': 'aws-chunked' }],
    ['a trailer', { 'x-amz-trailer': 'x-amz-checksum-crc32' }],
    ['a decoded length', { 'x-amz-decoded-content-length': '4' }],
  ])('refuses streaming: %s', (_, headers) => {
    expect(refusal(json(LOGS, 'Logs_20140328.PutLogEvents', { headers }))).toContain('streaming');
  });

  test('refuses headers that would change the call and drops the rest', () => {
    expect(refusal(json(LOGS, 'Logs_20140328.PutLogEvents', { headers: { 'x-amz-source-account': '1' } }))).toContain('x-amz-*');
    expect(refusal(form(EC2, 'Action=DescribeInstances&Version=2016-11-15', { headers: { 'content-encoding': 'gzip' } }))).toContain('compressed');
    const { headers } = prepare(json(LOGS, 'Logs_20140328.DescribeLogGroups', { headers: {
      authorization: 'AWS4-HMAC-SHA256 Credential=x', 'x-amz-date': '20200101T000000Z', 'x-amz-security-token': 'token',
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD', cookie: 'a=b', 'x-forwarded-host': 'evil.example', 'user-agent': 'aws-cli/2   test' } }));
    expect(Object.fromEntries(headers)).toEqual({ 'content-type': 'application/x-amz-json-1.1',
      'x-amz-target': 'Logs_20140328.DescribeLogGroups', 'user-agent': 'aws-cli/2 test' });
  });

  test('sends exactly the JSON type of the service, so the body is never read as a form', () => {
    for (const type of ['application/x-amz-json-1.1', 'application/x-amz-json-1.0; charset=x']) {
      const { headers } = prepare(json(SQS, 'AmazonSQS.ListQueues', { label: 'read', body: 'Action=PurgeQueue&Version=2012-11-05',
        headers: { 'content-type': type, 'smithy-protocol': 'rpc-v2-cbor' } }));
      expect(Object.fromEntries(headers)).toEqual({ 'content-type': 'application/x-amz-json-1.0', 'x-amz-target': 'AmazonSQS.ListQueues' });
    }
    expect(refusal(form(SQS, 'Action=ListQueues&Operation=PurgeQueue&Version=2012-11-05', { label: 'read' }))).toContain("couldn't tell");
    const query = prepare(form(SQS, 'Action=ListQueues&Version=2012-11-05', { headers: { 'smithy-protocol': 'rpc-v2-cbor', 'x-amzn-query-mode': 'true' } }));
    expect(Object.fromEntries(query.headers)).toEqual({ 'content-type': FORM });
  });

  test('checks names whatever their case', () => {
    expect(refusal(json('secretsmanager.us-east-1.amazonaws.com', 'secretsmanager.GetSECRETValue', { label: 'read' }))).toContain('not a known read');
    expect(refusal(json('codepipeline.us-east-1.amazonaws.com', 'CodePipeline_20150709.GetJobdetails'))).toContain('temporary credentials');
  });

  test("keeps CloudFront's staging header", () => {
    expect(prepare({ host: 'cloudfront.amazonaws.com', target: '/2020-05-31/distribution/E1/copy', headers: { staging: 'true' } }).headers.get('staging')).toBe('true');
  });

  test('takes signature parameters out of a presigned URL and a form', () => {
    const signed = 'X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA%2F1%2Feu-west-1%2Fiam%2Faws4_request&X-Amz-Security-Token=t&X-Amz-Signature=0';
    expect(prepare({ host: EC2, method: 'GET', target: `/?Action=DescribeRegions&Version=2016-11-15&${signed}` }).target)
      .toBe('/?Action=DescribeRegions&Version=2016-11-15');
    expect(prepare(form(EC2, `AWSAccessKeyId=x&Signature=y&SignatureVersion=2&Action=DescribeRegions&Version=2016-11-15`)).body.toString())
      .toBe('Action=DescribeRegions&Version=2016-11-15');
  });
});

const response = (body: string, status = 200, headers: Record<string, string> = {}) =>
  Object.assign(Readable.from([Buffer.from(body)]), { statusCode: status, headers }) as unknown as IncomingMessage;

interface Options {
  label?: Label; access?: 'read' | 'write'; function?: 'published' | 'draft_test'; second?: 'aws' | 'api-key' | 'secret';
  limits?: { requests: number; response_bytes: number }; services?: string[]; reply?: (verified: Verified, body: Buffer) => IncomingMessage;
  fingerprint?: string; bindingHash?: string;
}

async function fixture(options: Options = {}) {
  const { label = 'destructive', access = 'write', function: purpose } = options;
  const binding = awsDestinations({ regions: ['us-east-1', 'eu-west-1'], services: options.services ?? ['logs', 'ec2', 'sts', 'lambda', 'sqs'] });
  const fingerprint = bindingHash('aws-keys', binding).toString('hex');
  const expires = Date.now() + 30_000;
  const store = new MaterialStore();
  const connections = ['aws', ...(options.second ? ['other'] : [])];
  const claims = {
    kind: 'capability', runner_id: 'r', group_id: 'g', project_id: 'project', sub: 'step', claim_id: 'claim', generation: 1,
    exp: Math.floor(expires / 1000), step_deadline_ms: expires, destructive: label === 'destructive', connections, network: binding.hosts,
    ...(purpose === 'published' && label !== 'read' && { operation: { reference: 'operation' } }),
    ...(purpose && { function: { protocol_version: 1, purpose: { kind: purpose }, project_id: 'project', claim_id: 'claim', generation: 1,
      deadline_ms: expires, execution: { group_id: 'g', connections: { aws: { connection_id: 'aws',
        fingerprint: options.fingerprint ?? fingerprint, privilege: label, permits_mutation: label !== 'read' } } } } }),
  } as unknown as GrantClaims;
  const base = { step_run_id: 'step', runner_id: 'r', claim_id: 'claim', generation: 1, expires_at: new Date(expires).toISOString(), delivery: 'proxy' as const };
  store.put({ ...base, release_id: 'release', credential_id: 'aws', credential_type: 'aws-keys', binding, material: { fields: { ...EXAMPLE_KEYS } } });
  if (options.second) {
    store.put({ ...base, release_id: 'other', credential_id: 'other', ...(options.second === 'aws'
      ? { credential_type: 'aws-keys', binding: awsDestinations({ regions: ['us-east-1'], services: ['logs'] }), material: { fields: { ...EXAMPLE_KEYS } } }
      : options.second === 'secret'
        ? { credential_type: 'secret', binding: { type: 'secret', hosts: [LOGS], substitute: { headers: true } }, material: { fields: { value: 'another-secret-value' } } }
        : { credential_type: 'api-key', binding: { hosts: [LOGS], header_name: 'authorization', header_format: 'Bearer {}' }, material: { fields: { key: 'another-key-value' } } }),
    });
  }
  const layer = Object.fromEntries(binding.hosts.map((host) => [host, access]));
  const audits: unknown[][] = [];
  const seen: Verified[] = [];
  const send = vi.fn((async (_pinned, host, method, target, headers, body) => {
    expect(headers.get('host') ?? host).toBe(host);
    const verified = verifyAws({ method, url: target, headers: { ...Object.fromEntries(headers), host }, body });
    seen.push(verified);
    return options.reply?.(verified, body) ?? response('{"ok":true}');
  }) satisfies NonNullable<Parameters<typeof sandboxListener>[0]['send']>);
  const charge = vi.fn(async () => {});
  const fence = { begin: vi.fn(async (_input: object) => 'exchange'), confirm: vi.fn(async () => {}) };
  const listener = await sandboxListener({
    claims, store, layers: [layer, layer, layer], charge, receiptFence: fence, live: async () => {}, send,
    audit: async (...event: unknown[]) => { audits.push(event); },
    policy: async () => ({ connectionLimits: options.limits, credentialLabels: { aws: label, other: label },
      bindingHashes: { aws: options.bindingHash ?? fingerprint }, destructive: claims.destructive, layers: [layer, layer, layer] }),
    listenHost: '127.0.0.1', publicHost: '127.0.0.1', resolve: async () => ({ address: '8.8.8.8', family: 4 }),
  });
  const authorization = `Basic ${Buffer.from(`runbook:${listener.listener_secret}`).toString('base64')}`;
  async function call({ host, target = '/', method = 'POST', headers = {}, body = '' }: Call) {
    const address = new URL(listener.proxy_url);
    const socket = connect(Number(address.port), address.hostname, () => {
      socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\nProxy-Authorization: ${authorization}\r\n\r\n`);
    });
    const connected = await new Promise<string>((resolve, reject) => {
      socket.once('error', reject).once('data', (chunk) => resolve(chunk.toString()));
    });
    if (!connected.startsWith('HTTP/1.1 200')) { socket.destroy(); return connected; }
    const secured = tls({ socket, servername: host, ca: listener.ca_pem });
    const bytes = Buffer.from(body as string);
    secured.write(`${method} ${target} HTTP/1.1\r\nHost: ${host}\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')}${
      bytes.length || method !== 'GET' ? `Content-Length: ${bytes.length}\r\n` : ''}Connection: close\r\n\r\n`);
    secured.write(bytes);
    return new Promise<string>((resolve, reject) => {
      let result = '';
      secured.on('data', (chunk) => { result += chunk.toString(); });
      secured.once('error', reject).once('end', () => resolve(result));
    });
  }
  const sdk = ({ host, target = '/', method = 'POST', headers = {}, body = '' }: Call) => fetch(`${listener.proxy_url}/v1/request`, {
    method: 'POST', headers: { 'proxy-authorization': authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ connection: 'aws', method, url: `https://${host}${target}`,
      headers: Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, [value]])), body_base64: Buffer.from(body as string).toString('base64') }),
  });
  return { call, sdk, send, seen, audits, charge, fence, store, listener, close: () => { listener.close(); store.clear(); } };
}

const ok = /^HTTP\/1.1 200/;
const denied = /^HTTP\/1.1 403/;
const describeGroups = json(LOGS, 'Logs_20140328.DescribeLogGroups');

describe('AWS requests through the gateway', () => {
  test('signs from the bound host, whatever the client signed', async () => {
    const attempt = await fixture();
    try {
      const spoofed = { authorization: 'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7ATTACKER/20200101/eu-west-1/iam/aws4_request, SignedHeaders=host, Signature=00',
        'x-amz-date': '20200101T000000Z', 'x-amz-security-token': 'spoofed-token' };
      expect(await attempt.call(json(LOGS, 'Logs_20140328.DescribeLogGroups', { headers: spoofed }))).toMatch(ok);
      expect(await attempt.call(describeGroups)).toMatch(ok);
      expect(await attempt.call({ ...describeGroups, host: 'logs.eu-west-1.amazonaws.com' })).toMatch(ok);
      expect(await attempt.call({ host: LAMBDA, method: 'GET', target: '/2015-03-31/functions/arn%3Aaws%3Alambda%3Aus-east-1%3A1%3Afunction%3Aa%20b?Qualifier=caf%c3%a9&Marker=' })).toMatch(ok);
      expect(attempt.seen.map(({ service, region }) => `${service}/${region}`)).toEqual(['logs/us-east-1', 'logs/us-east-1', 'logs/eu-west-1', 'lambda/us-east-1']);
      for (const { mock } of [attempt.send]) for (const args of mock.calls) expect(JSON.stringify([...args[4]])).not.toContain('spoofed');
      expect(JSON.stringify(attempt.audits)).toContain('logs.DescribeLogGroups');
      expect(JSON.stringify(attempt.audits)).not.toMatch(/AKIA|wJalr/);
    } finally { attempt.close(); }
  });

  test('refuses hosts, services and regions the connection does not list', async () => {
    const attempt = await fixture();
    try {
      for (const host of ['iam.amazonaws.com', 'logs.us-west-2.amazonaws.com', 'abc123.execute-api.us-east-1.amazonaws.com',
        's3.us-east-1.amazonaws.com', 'bucket.s3.amazonaws.com', 'x.logs.us-east-1.amazonaws.com', 'logs.us-east-1.amazonaws.com.evil.example']) {
        expect(await attempt.call({ ...describeGroups, host })).toMatch(denied);
      }
      expect(attempt.send).not.toHaveBeenCalled();
    } finally { attempt.close(); }
  });

  test('tells the agent why a call was refused, without quoting it', async () => {
    const attempt = await fixture({ label: 'read' });
    try {
      const session = await attempt.call(form(STS, 'Action=GetSessionToken&Version=2011-06-15'));
      expect(session).toMatch(denied);
      expect(session).toContain('only GetCallerIdentity is allowed');
      const write = await attempt.call(json(LOGS, 'Logs_20140328.DeleteLogGroup', { body: '{"logGroupName":"private-name"}' }));
      expect(write).toMatch(denied);
      expect(write).toContain('read-only');
      expect(write).not.toContain('private-name');
      expect(attempt.send).not.toHaveBeenCalled();
      expect(await attempt.call(describeGroups)).toMatch(ok);
    } finally { attempt.close(); }
  });

  test('a read-only step refuses writes and still allows POST reads', async () => {
    const attempt = await fixture({ access: 'read' });
    try {
      // In the client's own error format, so the CLI shows the reason.
      const terminate = await attempt.call(form(EC2, 'Action=TerminateInstances&Version=2016-11-15'));
      expect(terminate).toMatch(denied);
      expect(terminate).toMatch(/<Response><Errors><Error><Code>RunbookGateway<\/Code><Message>[^<]*only reads/);
      expect(await attempt.call(json(LOGS, 'Logs_20140328.PutLogEvents'))).toMatch(denied);
      expect(attempt.send).not.toHaveBeenCalled();
      expect(await attempt.call(describeGroups)).toMatch(ok);
    } finally { attempt.close(); }
  });

  test('never returns the keys or the signature', async () => {
    let signature = '';
    const attempt = await fixture({ reply: () => {
      signature = /Signature=([0-9a-f]+)/.exec(attempt.send.mock.lastCall![4].get('authorization')!)![1]!;
      return response(`${EXAMPLE_KEYS.secret_access_key} ${EXAMPLE_KEYS.access_key_id} ${signature}`, 403, { 'x-echo': signature });
    } });
    try {
      const result = await attempt.call(describeGroups);
      expect(result).toMatch(denied);
      expect(signature).toHaveLength(64);
      for (const value of [...Object.values(EXAMPLE_KEYS), signature]) expect(result).not.toContain(value);
    } finally { attempt.close(); }
  });

  test('hides its own key ID in a reply without raising an incident', async () => {
    const attempt = await fixture({ reply: () => response(`{"AccessKeyId":"${EXAMPLE_KEYS.access_key_id}"}`) });
    try {
      expect(await attempt.call(describeGroups)).not.toContain(EXAMPLE_KEYS.access_key_id);
      expect(JSON.stringify(attempt.audits)).not.toContain('secret_in_response');
    } finally { attempt.close(); }
    const leaking = await fixture({ reply: () => response(`${EXAMPLE_KEYS.access_key_id} ${EXAMPLE_KEYS.secret_access_key}`) });
    try {
      expect(await leaking.call(describeGroups)).not.toContain(EXAMPLE_KEYS.secret_access_key);
      expect(JSON.stringify(leaking.audits)).toContain('secret_in_response');
    } finally { leaking.close(); }
  });

  test('limits one function attempt to the published number of calls', async () => {
    const attempt = await fixture({ function: 'published', label: 'read' });
    try {
      let refusedAt = 0;
      for (let i = 1; i <= 33 && !refusedAt; i++) if ((await attempt.sdk(describeGroups)).status !== 200) refusedAt = i;
      expect(refusedAt).toBe(33);
    } finally { attempt.close(); }
  });

  test('passes an AWS error reply through', async () => {
    const attempt = await fixture({ reply: () => response('{"__type":"ResourceNotFoundException","message":"no such group"}', 400) });
    try {
      const result = await attempt.call(describeGroups);
      expect(result).toMatch(/^HTTP\/1.1 400/);
      expect(result).toContain('ResourceNotFoundException');
    } finally { attempt.close(); }
  });

  test('does not follow or return a redirect', async () => {
    const attempt = await fixture({ reply: () => response('', 307, { location: 'https://evil.example/' }) });
    try {
      const result = await attempt.call(describeGroups);
      expect(result).toMatch(denied);
      expect(result).not.toContain('evil.example');
    } finally { attempt.close(); }
  });

  test.each(['aws', 'api-key', 'secret'] as const)('refuses a host shared with another connection: %s', async (second) => {
    const attempt = await fixture({ second });
    try {
      expect(await attempt.call(describeGroups)).toMatch(denied);
      expect(attempt.send).not.toHaveBeenCalled();
    } finally { attempt.close(); }
  });

  test('stops when the connection is revoked or its binding changed', async () => {
    const attempt = await fixture();
    try {
      expect(await attempt.call(describeGroups)).toMatch(ok);
      attempt.store.revokeCredential('aws');
      expect(await attempt.call(describeGroups)).toMatch(denied);
      expect(attempt.send).toHaveBeenCalledTimes(1);
    } finally { attempt.close(); }
    const changed = await fixture({ bindingHash: '0'.repeat(64) });
    try {
      expect(await changed.call(describeGroups)).toMatch(denied);
      expect(changed.send).not.toHaveBeenCalled();
    } finally { changed.close(); }
  });

  test('applies connection limits', async () => {
    const attempt = await fixture({ limits: { requests: 1, response_bytes: 1024 } });
    try {
      expect(await attempt.call(describeGroups)).toMatch(ok);
      expect(attempt.charge).toHaveBeenCalledWith({ connection: 'aws', max_requests: 200 });
      expect(await attempt.call(describeGroups)).toMatch(/^HTTP\/1.1 (?:413|429)/);
      expect(attempt.send).toHaveBeenCalledTimes(1);
    } finally { attempt.close(); }
  });

  test('gives the sandbox stand-in keys only', async () => {
    const attempt = await fixture();
    try {
      expect(attempt.listener.awsEnv).toEqual({
        AWS_ACCESS_KEY_ID: 'RUNBOOKGATEWAYSIGNS', AWS_SECRET_ACCESS_KEY: 'runbook-gateway-signs-requests',
        AWS_REGION: 'eu-west-1', AWS_DEFAULT_REGION: 'eu-west-1', AWS_EC2_METADATA_DISABLED: 'true', AWS_PAGER: '', MANPAGER: 'col -bx',
        AWS_DISABLE_REQUEST_COMPRESSION: 'true',
      });
    } finally { attempt.close(); }
  });

  test('functions: pinned, with writes only under a write receipt', async () => {
    const published = await fixture({ function: 'published' });
    try {
      expect((await published.sdk(describeGroups)).status).toBe(200);
      expect((await published.sdk(json(LOGS, 'Logs_20140328.PutLogEvents'))).status).toBe(200);
      expect(published.fence.begin.mock.calls).toEqual([[expect.objectContaining({ connection: 'aws', route: 'aws-write' })]]);
      expect((await published.sdk(form(STS, 'Action=GetSessionToken&Version=2011-06-15'))).status).toBe(403);
      // One write per function step, as with every connection.
      expect((await published.sdk(json(LOGS, 'Logs_20140328.PutLogEvents'))).status).toBe(403);
      expect(published.send).toHaveBeenCalledTimes(2);
    } finally { published.close(); }
    // A draft test only gets read connections, as with every type.
    const labelled = await fixture({ function: 'draft_test' });
    try {
      expect((await labelled.sdk(describeGroups)).status).toBe(403);
      expect(labelled.send).not.toHaveBeenCalled();
    } finally { labelled.close(); }
    const draft = await fixture({ function: 'draft_test', label: 'read' });
    try {
      expect((await draft.sdk(describeGroups)).status).toBe(200);
      expect((await draft.sdk(json(LOGS, 'Logs_20140328.PutLogEvents'))).status).toBe(403);
      expect(draft.send).toHaveBeenCalledTimes(1);
    } finally { draft.close(); }
    const repinned = await fixture({ function: 'published', fingerprint: '0'.repeat(64) });
    try {
      expect((await repinned.sdk(describeGroups)).status).toBe(403);
      expect(repinned.send).not.toHaveBeenCalled();
    } finally { repinned.close(); }
  });
});

describe('Test connection', () => {
  const run = async (request: object) => {
    const send = vi.fn(async (url: URL, init: RequestInit) => {
      const headers = { ...Object.fromEntries(new Headers(init.headers)), host: url.host };
      expect(verifyAws({ method: init.method!, url: url.pathname, headers, body: Buffer.from(init.body as string) }))
        .toMatchObject({ service: 'sts', region: 'eu-west-1' });
      return new Response('<Arn>arn:aws:iam::123456789012:user/example</Arn>');
    });
    const store = new MaterialStore();
    store.put({
      release_id: 'test', step_run_id: 'test:test', runner_id: 'r', claim_id: 'test', generation: 1, credential_id: 'aws', credential_type: 'aws-keys',
      expires_at: new Date(Date.now() + 30_000).toISOString(), delivery: 'proxy',
      binding: awsDestinations({ regions: ['us-east-1', 'eu-west-1'], services: ['logs'] }), material: { fields: { ...EXAMPLE_KEYS } },
    });
    const result = await testConnectionRoute(store, send as never).handle({ caller: 'vault', params: {}, body: { release_id: 'test', request } });
    store.clear();
    return { send, body: result.body as GatewayTestResponse };
  };
  test('signs GetCallerIdentity and returns only the status', async () => {
    const { send, body } = await run({ url: 'https://sts.eu-west-1.amazonaws.com/', method: 'POST', body: AWS_IDENTITY_BODY });
    expect(send).toHaveBeenCalledTimes(1);
    expect(body).toEqual({ outcome: 'response', status: 200 });
  });
  test.each([
    { url: 'https://sts.eu-west-1.amazonaws.com/', method: 'POST', body: 'Action=GetSessionToken&Version=2011-06-15' },
    { url: 'https://evil.example/', method: 'POST', body: AWS_IDENTITY_BODY },
  ])('sends nothing else: %o', async (request) => {
    const { send, body } = await run(request);
    expect(send).not.toHaveBeenCalled();
    expect(body.outcome).not.toBe('response');
  });
});
