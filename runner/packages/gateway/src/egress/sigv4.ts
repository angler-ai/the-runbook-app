// AWS Signature Version 4, header form, for every service but S3 (which
// encodes paths differently). Checked against botocore's own signer in
// test/aws-sigv4.test.ts. The caller passes a request in the exact form it
// will send: nothing may change after signing except the unsigned headers.
import { createHash, createHmac } from 'node:crypto';
import type { AwsKeys } from '@runbook/runner-shared/aws-services';

/** Headers a proxy or HTTP library may set or drop on the way, so never signed. */
const UNSIGNED = new Set(['accept-encoding', 'connection', 'content-length', 'user-agent']);

export interface SigV4Request {
  method: string;
  /** Percent-encoded once, as sent: the signature encodes it again. */
  path: string;
  /** Percent-encoded names and values, in the order sent. */
  query: readonly (readonly [string, string])[];
  /** Must hold `host`. Gains `x-amz-date` and `authorization`. */
  headers: Headers;
  body: Buffer;
}

const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const hmac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value, 'utf8').digest();

/** RFC 3986: everything but the unreserved characters. */
export const uriEncode = (bytes: Buffer): string => {
  let out = '';
  for (const byte of bytes) {
    const character = String.fromCharCode(byte);
    out += /[A-Za-z0-9_.~-]/.test(character) ? character : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
};

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Signs `request` and returns what must never come back in a response: the derived keys and the signature. */
export function signSigV4(request: SigV4Request, keys: AwsKeys, service: string, region: string, now = new Date()): string[] {
  const { headers } = request;
  const time = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const date = time.slice(0, 8);
  headers.delete('authorization');
  headers.set('x-amz-date', time);

  const signed = [...headers].filter(([name]) => !UNSIGNED.has(name)).sort(([a], [b]) => order(a, b));
  const names = signed.map(([name]) => name).join(';');
  const canonical = [
    request.method,
    request.path.split('/').map((segment) => uriEncode(Buffer.from(segment, 'utf8'))).join('/'),
    [...request.query].sort(([a, x], [b, y]) => order(a, b) || order(x, y)).map(([name, value]) => `${name}=${value}`).join('&'),
    ...signed.map(([name, value]) => `${name}:${value.trim().replace(/ +/g, ' ')}`),
    '',
    names,
    sha256(request.body),
  ].join('\n');

  const scope = `${date}/${region}/${service}/aws4_request`;
  const derived: Buffer[] = [];
  let key = hmac(`AWS4${keys.secret_access_key}`, date);
  derived.push(key);
  for (const part of [region, service, 'aws4_request']) derived.push(key = hmac(key, part));
  const signature = hmac(key, `AWS4-HMAC-SHA256\n${time}\n${scope}\n${sha256(canonical)}`).toString('hex');
  headers.set('authorization',
    `AWS4-HMAC-SHA256 Credential=${keys.access_key_id}/${scope}, SignedHeaders=${names}, Signature=${signature}`);
  return [signature, ...derived.flatMap((bytes) => [bytes.toString('hex'), bytes.toString('hex').toUpperCase(),
    bytes.toString('base64').replace(/=+$/, ''), bytes.toString('base64url')])];
}
