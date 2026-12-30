// Requests through an `aws-keys` credential. The gateway works out which AWS
// operation a request is, drops everything the client signed, rebuilds the
// request in one unambiguous form and signs that (sigv4.ts). The service and
// region come from the credential's binding for the host, never the request.
//
// Anything whose operation can't be read in exactly one way is refused: AWS
// must not be able to see another operation than the one checked here.
import type { IncomingHttpHeaders } from 'node:http';
import { AWS_IDENTITY_BODY, AWS_WRITE_ROUTE, awsDestination, type AwsKeys, type AwsService } from '@runbook/runner-shared/aws-services';
import { HttpError } from '@runbook/runner-shared/http';
import type { MaterialPush } from '@runbook/runner-shared/contracts/internal';
import { deny } from './rules.ts';
import { signSigV4, uriEncode } from './sigv4.ts';

/** Fixed messages: they never quote the request. */
const REFUSALS = {
  ambiguous: "couldn't tell which AWS operation this is. Send one standard AWS CLI, SDK or Query API request",
  streaming: 'streaming and chunk-signed AWS uploads are not supported. Send the whole body in one request',
  encoding: 'compressed AWS requests are not supported here. Set AWS_DISABLE_REQUEST_COMPRESSION=true',
  header: 'the request has an x-amz-* header this connection does not support',
  credentials: 'this AWS call returns temporary credentials, which connections never allow',
  sts: 'only GetCallerIdentity is allowed on AWS STS',
  read: 'this AWS connection is read-only, and this call is not a known read',
} as const;

export class AwsRefused extends HttpError {
  constructor(reason: keyof typeof REFUSALS) {
    super(403, 'egress.aws_refused', `Runbook egress denied by the AWS connection: ${REFUSALS[reason]}`);
  }
}

const READ = /^(?:Describe|Get|List|BatchGet|Lookup|Filter)[A-Z]/;
/** Not reads, whatever the name says: they hand out a password, token or secret value, or take a task. */
const NOT_READ = /^(?:(?:Batch)?Get.*(?:Credentials|Token|Secret|Password)|GetActivityTask$)/i;
const HARMLESS = new Set(['GetAccountPasswordPolicy', 'GetRandomPassword']);
/** Outside STS, the calls that return AWS session credentials. Refused whatever the label or AWS policy. */
const SESSION_CREDENTIALS = new Set(['codepipeline.GetJobDetails', 'codepipeline.GetThirdPartyJobDetails',
  'codepipeline.PollForJobs', 'codepipeline.PollForThirdPartyJobs', 'ssm.GetAccessToken'].map((name) => name.toLowerCase()));

const OPERATION = /^[A-Z][A-Za-z0-9]{0,127}$/;
/** Forwarded and signed. Other headers are dropped, and other x-amz-* headers are refused. */
const FORWARDED = new Set(['accept', 'content-type', 'content-encoding', 'user-agent', 'if-match', 'if-none-match', 'staging',
  'x-amz-target', 'x-amz-user-agent', 'x-amzn-query-mode', 'smithy-protocol', 'amz-sdk-invocation-id', 'amz-sdk-request',
  'x-amz-invocation-type', 'x-amz-log-type', 'x-amz-client-context']);
/** What a client's own signature adds. Always dropped. */
const CLIENT_AUTH = new Set(['authorization', 'x-amz-date', 'x-amz-security-token', 'x-amz-content-sha256', 'x-amz-region-set',
  'x-amz-algorithm', 'x-amz-credential', 'x-amz-signedheaders', 'x-amz-signature', 'x-amz-expires']);
/** The same in a query string or form body, with Signature Version 2's names. */
const AUTH_PARAMETER = /^(?:x-amz-.*|awsaccesskeyid|signature|signatureversion|signaturemethod|securitytoken)$/i;

type Pairs = [name: string, value: string][];

/** Percent-decodes to bytes and encodes them again, so there is one spelling of each value. */
function normalize(text: string, form: boolean): string {
  if (/%(?![0-9A-Fa-f]{2})/.test(text) || /[^\x21-\x7e]/.test(text)) throw new AwsRefused('ambiguous');
  const bytes = Buffer.from((form ? text.replaceAll('+', '%20') : text)
    .replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
  return uriEncode(bytes);
}

function parameters(text: string): Pairs {
  if (!text) return [];
  if (/[;#]/.test(text)) throw new AwsRefused('ambiguous');
  return text.split('&').filter(Boolean).flatMap((part): Pairs => {
    const at = part.indexOf('=');
    const name = normalize(at < 0 ? part : part.slice(0, at), true);
    // A parameter name AWS might trim, fold or decode again is refused, not guessed at.
    if (!/^[A-Za-z0-9_.~-]+$/.test(name)) throw new AwsRefused('ambiguous');
    return AUTH_PARAMETER.test(name) ? [] : [[name, normalize(at < 0 ? '' : part.slice(at + 1), true)]];
  });
}

const encoded = (pairs: Pairs) => pairs.map(([name, value]) => `${name}=${value}`).join('&');

function normalizedPath(path: string): string {
  const segments = path.split('/').slice(1).map((segment) => normalize(segment, false));
  if (!path.startsWith('/') || segments.some((segment, index) => /^\.\.?$/.test(segment) || /%(?:[01][0-9A-F]|7F)/.test(segment) ||
      (!segment && index < segments.length - 1))) throw new AwsRefused('ambiguous');
  return `/${segments.join('/')}`;
}

function forwardedHeaders(client: Headers): Headers {
  const headers = new Headers();
  for (const [name, value] of client) {
    if (/^(?:x-amz-trailer|x-amz-decoded-content-length)$/.test(name) ||
        (name === 'x-amz-content-sha256' && /^streaming-/i.test(value.trim())) ||
        (name === 'content-encoding' && /aws-chunked/i.test(value))) throw new AwsRefused('streaming');
  }
  for (const [name, value] of client) {
    if (CLIENT_AUTH.has(name)) continue;
    if (!FORWARDED.has(name)) {
      if (name.startsWith('x-amz-')) throw new AwsRefused('header');
      continue;
    }
    // Signed values are compared byte for byte, so only plain ones go out.
    const plain = value.trim().replace(/[ \t]+/g, ' ');
    if (/[^\x20-\x7e]/.test(plain)) throw new AwsRefused('ambiguous');
    if (name === 'content-encoding') {
      if (plain.toLowerCase() === 'identity') continue;
      if (plain.toLowerCase() !== 'gzip') throw new AwsRefused('encoding');
    }
    headers.set(name, plain);
  }
  return headers;
}

export interface AwsPrepared {
  service: AwsService;
  region: string;
  /** `service.Operation`, or `service.METHOD` for a REST service. For the audit log. */
  operation: string;
  /** Matches the synthetic policy the core sees (`awsFunctionPolicy`). */
  route: { id: string; effect: 'read' | 'write' };
  method: string;
  path: string;
  query: Pairs;
  target: string;
  headers: Headers;
  body: Buffer;
}

/** Checks a request and rebuilds it. It isn't signed yet: see `signAws`. */
export function prepareAws(binding: Record<string, unknown>, request: {
  host: string; target: string; method: string; headers: Headers; body: Buffer; label: unknown;
}): AwsPrepared {
  const { service, region } = awsDestination(binding, request.host) ?? deny();
  let { method, body } = request;
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) throw new AwsRefused('ambiguous');
  const headers = forwardedHeaders(request.headers);
  const split = request.target.indexOf('?');
  let path = normalizedPath(split < 0 ? request.target : request.target.slice(0, split));
  let query = split < 0 ? [] : parameters(request.target.slice(split + 1));
  const type = (headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const target = headers.get('x-amz-target');
  const isAction = ([name]: [string, string]) => name.toLowerCase() === 'action';
  let operation: string;
  let read: boolean;

  if (service.rest) {
    if (target !== null || query.some(isAction)) throw new AwsRefused('ambiguous');
    operation = method;
    for (const name of ['smithy-protocol', 'x-amzn-query-mode']) headers.delete(name);
    read = method === 'GET' || method === 'HEAD' || (method === 'POST' && !!service.reads?.includes(path));
    // The service ignores a GET body, but one is never needed.
    if ((method === 'GET' || method === 'HEAD') && body.length) throw new AwsRefused('ambiguous');
  } else {
    const rpc = /^\/service\/([A-Za-z0-9_.]+)\/operation\/([A-Za-z0-9]+)$/.exec(path);
    if (rpc || target !== null) {
      // X-Amz-Target with a JSON body, or Smithy RPC v2 with a CBOR body.
      const name = target === null ? `${rpc![1]}.${rpc![2]}` : target;
      const at = name.lastIndexOf('.');
      const accepted = rpc ? target === null && type === 'application/cbor' && headers.get('smithy-protocol') === 'rpc-v2-cbor'
        : path === '/' && /^application\/x-amz-json-1\.[01]$/.test(type);
      if (!accepted || method !== 'POST' || query.length || !service.target || name.slice(0, at) !== service.target) {
        throw new AwsRefused('ambiguous');
      }
      // SQS and CloudWatch also speak Query. Exactly their own JSON type goes
      // out, so they can't read the body as a form with another Action.
      if (!rpc) {
        headers.set('content-type', `application/x-amz-json-${service.json ?? '1.1'}`);
        headers.delete('smithy-protocol');
      }
      operation = name.slice(at + 1);
    } else {
      // Query protocol: one Action, in the query string or in a form body, not both.
      if (!service.query || path !== '/' || (method !== 'GET' && method !== 'POST') || (query.length && body.length)) {
        throw new AwsRefused('ambiguous');
      }
      if (headers.has('content-encoding')) throw new AwsRefused('encoding');
      for (const name of ['smithy-protocol', 'x-amzn-query-mode']) headers.delete(name);
      let pairs = query;
      if (body.length) {
        if (method !== 'POST' || type !== 'application/x-www-form-urlencoded') throw new AwsRefused('ambiguous');
        pairs = parameters(body.toString('latin1'));
        body = Buffer.from(encoded(pairs));
        headers.set('content-type', 'application/x-www-form-urlencoded; charset=utf-8');
      }
      // An old alias of Action. No operation in the catalog has a parameter with this name.
      if (pairs.some(([name]) => name.toLowerCase() === 'operation')) throw new AwsRefused('ambiguous');
      for (const key of ['action', 'version']) {
        const found = pairs.filter(([name]) => name.toLowerCase() === key);
        if (found.length !== 1 || !/^(?:Action|Version)$/.test(found[0]![0])) throw new AwsRefused('ambiguous');
      }
      operation = pairs.find(isAction)![1];
    }
    if (!OPERATION.test(operation)) throw new AwsRefused('ambiguous');
    read = (READ.test(operation) && (!NOT_READ.test(operation) || HARMLESS.has(operation))) || !!service.reads?.includes(operation);
  }

  if (service.id === 'sts') {
    // Any IAM user may call GetSessionToken. STS never sees the client's own
    // bytes: the one allowed call is written out here.
    if (operation !== 'GetCallerIdentity') throw new AwsRefused('sts');
    method = 'POST';
    path = '/';
    query = [];
    body = Buffer.from(AWS_IDENTITY_BODY);
    headers.set('content-type', 'application/x-www-form-urlencoded; charset=utf-8');
  }
  const name = `${service.id}.${operation}`;
  if (SESSION_CREDENTIALS.has(name.toLowerCase())) throw new AwsRefused('credentials');
  if (!read && request.label === 'read') throw new AwsRefused('read');
  if (!body.length) headers.delete('content-encoding');
  return {
    service, region, operation: name.slice(0, 64), method, path, query, headers, body,
    route: read ? { id: 'aws-read', effect: 'read' } : { id: AWS_WRITE_ROUTE, effect: 'write' },
    target: query.length ? `${path}?${encoded(query)}` : path,
  };
}

/** A gateway error in the form an XML-protocol AWS client reads, or undefined for other requests. */
export function awsErrorXml(binding: Record<string, unknown>, host: string, headers: IncomingHttpHeaders, message: string): string | undefined {
  const service = awsDestination(binding, host)?.service;
  if (!service) return undefined;
  const xml = service.query ? !headers['x-amz-target'] && headers['smithy-protocol'] === undefined
    // The global REST services, CloudFront and Route 53, speak XML. The regional ones speak JSON.
    : service.rest && service.global;
  if (!xml) return undefined;
  const text = message.trim().replace(/[<>&]/g, (c) => `&#${c.charCodeAt(0)};`);
  const error = `<Error><Code>RunbookGateway</Code><Message>${text}</Message></Error>`;
  return service.id === 'ec2' ? `<Response><Errors>${error}</Errors><RequestID>none</RequestID></Response>`
    : `<ErrorResponse>${error}<RequestId>none</RequestId></ErrorResponse>`;
}

export function awsKeys(release: MaterialPush): AwsKeys {
  const { access_key_id, secret_access_key } = release.material.fields;
  if (!access_key_id || !secret_access_key) deny();
  return { access_key_id, secret_access_key };
}

/** Signs a prepared request. `headers` must be final: only the signature may be added after this. */
export function signAws(prepared: AwsPrepared, headers: Headers, keys: AwsKeys): string[] {
  const { service, region, method, path, query, body } = prepared;
  return signSigV4({ method, path, query, headers, body }, keys, service.signing ?? service.host, region);
}
