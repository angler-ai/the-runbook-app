// The real AWS CLI in the sandbox image, through the real gateway, against a
// local AWS stand-in that checks every signature itself.
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import Docker from 'dockerode';
import { expect, it, vi } from 'vitest';
import { bindingHash } from '@runbook/runner-shared/binding';
import { awsDestinations } from '@runbook/runner-shared/aws-services';
import type { GrantClaims, Label } from '@runbook/runner-shared/contracts/core';
import { DockerSandboxBackend } from '../../sandbox-ctl/src/docker.ts';
import { MaterialStore } from '../../gateway/src/material.ts';
import { sandboxListener } from '../../gateway/src/egress/listener.ts';
import * as rules from '../../gateway/src/egress/rules.ts';
import { EXAMPLE_KEYS, verifyAws } from '../../gateway/test-utils/fake-aws.ts';

const socket = process.env.RUNNER_TEST_DOCKER_SOCKET ?? process.env.DOCKER_HOST?.replace(/^unix:\/\//, '');
const docker = new Docker({ socketPath: socket ?? '/var/run/docker.sock' });
const available = Boolean(socket) && await docker.ping().then(() => true, () => false);

/** Just enough CBOR for a Smithy RPC v2 reply: maps, lists, text and small numbers. */
function cbor(value: unknown): Buffer {
  const head = (major: number, n: number) => n < 24 ? Buffer.from([major << 5 | n]) : Buffer.from([major << 5 | 25, n >> 8, n & 255]);
  if (typeof value === 'number') return head(0, value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Array.isArray(value)) return Buffer.concat([head(4, value.length), ...value.map(cbor)]);
  const entries = Object.entries(value as object);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([key, item]) => [cbor(key), cbor(item)])]);
}

interface Seen { service: string; region: string; operation: string; protocol: string; type?: string }

function fakeAws(seen: Seen[], problems: string[]) {
  return http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
      const body = Buffer.concat(chunks);
      const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name, String(value)]));
      let verified;
      try {
        verified = verifyAws({ method: request.method!, url: request.url!, headers, body });
      } catch (error) {
        problems.push(`${headers.host} ${(error as Error).message}`);
        response.writeHead(403).end();
        return;
      }
      const target = headers['x-amz-target'];
      const rpc = /\/operation\/(\w+)$/.exec(request.url!)?.[1];
      const form = new URLSearchParams(body.length ? body.toString() : request.url!.split('?')[1]);
      const operation = target?.split('.').at(-1) ?? rpc ?? form.get('Action') ?? `${request.method} ${request.url}`;
      const protocol = rpc ? 'cbor' : target ? 'json' : 'query';
      seen.push({ service: verified.service, region: verified.region, operation, protocol, type: headers['content-type'] });
      const more = body.includes('page-2');
      const send = (value: object, status = 200) => rpc
        ? response.writeHead(status, { 'content-type': 'application/cbor', 'smithy-protocol': 'rpc-v2-cbor' }).end(cbor(value))
        : response.writeHead(status, { 'content-type': 'application/x-amz-json-1.1' }).end(JSON.stringify(value));
      const xml = (text: string) => response.writeHead(200, { 'content-type': 'text/xml' }).end(text);
      switch (`${verified.service}.${operation}`) {
        case 'logs.DescribeLogGroups':
          return send({ logGroups: [{ logGroupName: more ? '/app/two' : '/app/one' }], ...(!more && { nextToken: 'page-2' }) });
        case 'logs.GetLogEvents':
          return send({ __type: 'com.amazonaws.logs#ResourceNotFoundException', message: 'The specified log group does not exist.' }, 400);
        case 'logs.PutRetentionPolicy':
          return send({});
        case 'monitoring.ListMetrics':
          if (protocol === 'query') {
            return xml('<ListMetricsResponse xmlns="http://monitoring.amazonaws.com/doc/2010-08-01/"><ListMetricsResult><Metrics><member><MetricName>CPUUtilization</MetricName></member></Metrics></ListMetricsResult></ListMetricsResponse>');
          }
          return send({ Metrics: [{ Namespace: 'AWS/EC2', MetricName: 'CPUUtilization' }] });
        case 'monitoring.GetMetricData':
          return send({ MetricDataResults: [{ Id: 'cpu', Label: 'CPUUtilization', StatusCode: 'Complete' }] });
        case 'monitoring.PutMetricData':
          return send({});
        case 'sqs.ListQueues':
          return send({ QueueUrls: [`https://sqs.us-east-1.amazonaws.com/123456789012/${more ? 'two' : 'one'}`], ...(!more && { NextToken: 'page-2' }) });
        case 'sqs.GetQueueAttributes':
          // SQS names its older error code in a header, for clients that ask with x-amzn-query-mode.
          if (headers['x-amzn-query-mode'] === 'true') response.setHeader('x-amzn-query-error', 'AWS.SimpleQueueService.NonExistentQueue;Sender');
          return send({ __type: 'com.amazonaws.sqs#QueueDoesNotExist', message: 'The specified queue does not exist.' }, 400);
        case 'sqs.SendMessage':
          return send({ MD5OfMessageBody: '5d41402abc4b2a76b9719d911017c592', MessageId: 'example-message' });
        case 'ec2.DescribeInstances':
          return xml(`<DescribeInstancesResponse xmlns="http://ec2.amazonaws.com/doc/2016-11-15/"><reservationSet><item><instancesSet><item><instanceId>${
            more ? 'i-two' : 'i-one'}</instanceId></item></instancesSet></item></reservationSet>${more ? '' : '<nextToken>page-2</nextToken>'}</DescribeInstancesResponse>`);
        case 'ecs.ListClusters':
          return send({ clusterArns: ['arn:aws:ecs:us-east-1:123456789012:cluster/example'] });
        case 'sts.GetCallerIdentity':
          return xml('<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::123456789012:user/example</Arn><UserId>AIDAEXAMPLE</UserId><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>');
        default:
          if (request.url!.startsWith('/2015-03-31/functions')) return send({ Functions: [{ FunctionName: 'naïve fn' }] });
          problems.push(`unexpected ${verified.service}.${operation}`);
          return send({}, 500);
      }
    });
  });
}

it.skipIf(!available)('runs the AWS CLI in the hardened sandbox with keys only the gateway holds', async () => {
  const id = `rb-aws-${randomUUID()}`;
  const image = process.env.RUNNER_TEST_SANDBOX_IMAGE ?? 'runbook-sandbox:1';
  const store = new MaterialStore();
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 170;
  const services = ['logs', 'cloudwatch', 'ec2', 'ecs', 'sts', 'lambda', 'sqs'];
  const binding = awsDestinations({ regions: ['us-east-1', 'eu-west-1'], services });
  const claims: GrantClaims = {
    iss: 'https://core.example', aud: 'runner:runner', kind: 'capability', sub: id, claim_id: 'claim', generation: 1,
    runner_id: 'runner', group_id: 'group', agent_id: 'agent', agent_version: '1', project_id: 'project', destructive: false,
    network: binding.hosts, connections: ['aws'], model_profile: null, max_tokens: null, timeout_ms: null, step_deadline_ms: null,
    iat, exp, jti: 'aws-fixture',
  };
  const layer = Object.fromEntries(binding.hosts.map((host) => [host, 'write' as const]));
  let label: Label = 'read';
  const policy = () => ({ layers: [layer, layer, layer], credentialLabels: { aws: label }, destructive: false,
    bindingHashes: { aws: bindingHash('aws-keys', binding).toString('hex') } });
  store.put({
    release_id: 'aws', credential_id: 'aws', step_run_id: id, claim_id: 'claim', generation: 1, runner_id: 'runner',
    expires_at: new Date(exp * 1000).toISOString(), delivery: 'proxy', credential_type: 'aws-keys', binding,
    material: { fields: { ...EXAMPLE_KEYS } },
  });
  const seen: Seen[] = [];
  const problems: string[] = [];
  const outputs: string[] = [];
  const audits: unknown[] = [];
  const upstream = fakeAws(seen, problems);
  const backend = new DockerSandboxBackend(docker, image, `${id}-gateway`);
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  // Only the gateway's upstream connection is redirected. TLS to it is the one part not covered here.
  vi.spyOn(rules, 'pinnedAddress').mockResolvedValue({ address: '127.0.0.1', family: 4 });
  vi.spyOn(https, 'request').mockImplementation(((options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) =>
    http.request({ ...options, hostname: '127.0.0.1', port: address.port }, callback)) as typeof https.request);
  const listener = await sandboxListener({ claims, store, layers: policy().layers, policy: async () => policy(),
    audit: async (...event: unknown[]) => { audits.push(event); }, listenHost: '0.0.0.0', publicHost: '127.0.0.1' });
  const gateway = await docker.createContainer({
    Image: image, name: `${id}-gateway`, Entrypoint: ['/usr/local/bin/node', '-e'],
    Cmd: [`const net = require('node:net');
      net.createServer(socket => {
        const host = net.connect(${new URL(listener.proxy_url).port}, 'host.docker.internal');
        host.on('error', () => socket.destroy());
        socket.on('error', () => host.destroy());
        socket.pipe(host).pipe(socket);
      }).listen(8888);`],
    HostConfig: { ExtraHosts: ['host.docker.internal:host-gateway'] },
  });
  try {
    await gateway.start();
    const network = await backend.allocateNetwork(id);
    try {
      const sandbox = await backend.start(id, network, 'small', { ...listener, proxy_url: `http://${network.gatewayAddress}:8888/` });
      sandbox.env = listener.awsEnv;
      const run = async (command: string) => {
        const result = await backend.exec(sandbox, { argv: ['/bin/bash', '-c', command], cwd: '/workspace', timeout_s: 30 });
        outputs.push(result.stdout, result.stderr);
        return result;
      };
      const ok = async (command: string) => {
        const result = await run(command);
        expect(result, `${command}\n${result.stderr}`).toMatchObject({ exit_code: 0 });
        return result.stdout;
      };
      const refused = async (command: string, reason: RegExp) => {
        const before = seen.length;
        const result = await run(command);
        expect(result.exit_code, command).not.toBe(0);
        expect(result.stderr + result.stdout, command).toMatch(reason);
        expect(seen.length, command).toBe(before);
      };

      // Reads through every protocol the CLI speaks, with pagination.
      expect((await ok('aws logs describe-log-groups --query "logGroups[].logGroupName" --output text')).split(/\s+/).filter(Boolean))
        .toEqual(['/app/one', '/app/two']);
      expect(await ok('aws cloudwatch list-metrics --namespace AWS/EC2 --output text')).toContain('CPUUtilization');
      expect(await ok(`aws cloudwatch get-metric-data --start-time 2026-01-01T00:00:00Z --end-time 2026-01-02T00:00:00Z --metric-data-queries '${
        JSON.stringify([{ Id: 'cpu', Expression: 'SEARCH(\'{AWS/EC2,InstanceId} CPUUtilization\', \'Average\')'.replaceAll("'", '"') }])}'`)).toContain('"Complete"');
      expect((await ok('aws sqs list-queues --page-size 1 --query "QueueUrls[]" --output text')).split(/\s+/).filter(Boolean)).toHaveLength(2);
      expect(await ok('aws ec2 describe-instances --filters "Name=tag:Name,Values=a b&c=é" --query "Reservations[].Instances[].InstanceId" --output json'))
        .toMatch(/i-one[^]*i-two/);
      expect(await ok('aws ecs list-clusters --region eu-west-1')).toContain('cluster/example');
      expect(await ok('aws lambda list-functions --max-items 5')).toContain('Functions');
      expect(await ok('aws sts get-caller-identity --query Account --output text')).toBe('123456789012\n');
      // No signature at all, and a gateway-signed Query call from curl.
      expect(await ok('curl -fsS "https://ec2.us-east-1.amazonaws.com/?Action=DescribeInstances&Version=2016-11-15"')).toContain('i-one');
      expect(new Set(seen.map(({ region }) => region))).toEqual(new Set(['us-east-1', 'eu-west-1']));

      // AWS's own error reaches the CLI unchanged.
      const missing = await run('aws logs get-log-events --log-group-name /none --log-stream-name none');
      expect(missing.exit_code).toBe(254);
      expect(missing.stderr).toContain('ResourceNotFoundException');

      const queue = '--queue-url https://sqs.us-east-1.amazonaws.com/123456789012/example';
      expect((await run(`aws sqs get-queue-attributes ${queue}`)).stderr).toContain('(AWS.SimpleQueueService.NonExistentQueue)');

      // Refused before anything is sent.
      await refused('aws sts get-session-token', /\(RunbookGateway\) when calling the GetSessionToken operation: .*only GetCallerIdentity is allowed/);
      await refused('aws ec2 terminate-instances --instance-ids i-1234567890abcdef0', /\(RunbookGateway\) when calling the TerminateInstances operation: .*read-only/);
      await refused('aws sts assume-role --role-arn arn:aws:iam::123456789012:role/admin --role-session-name example', /only GetCallerIdentity is allowed/);
      await refused('curl -sS --fail-with-body -d "Action=GetSessionToken&Version=2011-06-15" https://sts.us-east-1.amazonaws.com/', /only GetCallerIdentity/);
      await refused('aws logs put-retention-policy --log-group-name /app/one --retention-in-days 1', /read-only/);
      await refused(`aws sqs send-message ${queue} --message-body hello`, /when calling the SendMessage operation: .*read-only/);
      await refused('aws iam list-users', /egress|proxy|403/i);
      await refused('aws logs describe-log-groups --region us-west-2', /egress|proxy|403/i);
      await refused('aws s3 ls s3://example-bucket', /egress|proxy|403/i);

      // A write connection may write, and still gets no session credentials.
      label = 'write';
      await ok('aws logs put-retention-policy --log-group-name /app/one --retention-in-days 1');
      await ok('aws cloudwatch put-metric-data --namespace Example --metric-name Runs --value 1');
      expect(await ok(`aws sqs send-message ${queue} --message-body hello`)).toContain('example-message');
      await refused('aws sts get-session-token', /only GetCallerIdentity is allowed/);

      // Each JSON service gets exactly its own content type, so none can read the body another way.
      const types = new Map(seen.filter(({ protocol }) => protocol === 'json').map(({ service, type }) => [service, type]));
      expect(Object.fromEntries(types)).toMatchObject({ logs: 'application/x-amz-json-1.1', ecs: 'application/x-amz-json-1.1', sqs: 'application/x-amz-json-1.0' });
      expect([undefined, 'application/x-amz-json-1.0']).toContain(types.get('monitoring'));

      // The sandbox holds stand-ins only, wherever an agent might look.
      const environment = await ok('env; aws configure list; aws configure export-credentials --format env; cat /proc/self/environ | tr "\\0" "\\n"; ls -A ~');
      expect(environment).toContain('RUNBOOKGATEWAYSIGNS');
      const debug = await run('aws logs describe-log-groups --debug 2>&1');
      expect(debug.stdout).toContain('AWS4-HMAC-SHA256');

      store.revokeCredential('aws');
      await refused('aws logs describe-log-groups', /egress|proxy|403/i);
      expect(problems).toEqual([]);
      for (const text of [...outputs, JSON.stringify(audits)]) {
        for (const value of Object.values(EXAMPLE_KEYS)) expect(text).not.toContain(value);
      }
    } finally {
      await backend.destroy(id, network);
    }
  } finally {
    await gateway.remove({ force: true, v: true });
    listener.close();
    vi.restoreAllMocks();
    store.clear();
    upstream.close();
  }
}, 170_000);
