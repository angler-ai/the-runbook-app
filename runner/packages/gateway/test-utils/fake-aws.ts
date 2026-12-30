// A stand-in for AWS that checks Signature Version 4 from the bytes it
// received. Written apart from src/egress/sigv4.ts, so a mistake there can't
// hide here: it trusts nothing but the raw request and the example key.
import { createHash, createHmac } from 'node:crypto';

export const EXAMPLE_KEYS = { access_key_id: 'AKIAIOSFODNN7EXAMPLE', secret_access_key: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };

export interface WireRequest { method: string; url: string; headers: Record<string, string>; body: Buffer }
export interface Verified { service: string; region: string; signedHeaders: string[] }

const hex = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const mac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest();
const quote = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Returns what the signature covers, or throws with the reason AWS would refuse it. */
export function verifyAws(request: WireRequest, now = Date.now()): Verified {
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/
    .exec(request.headers.authorization ?? '');
  if (!match) throw new Error('MissingAuthenticationToken');
  const [, keyId, date, region, service, names, signature] = match as unknown as string[];
  if (keyId !== EXAMPLE_KEYS.access_key_id) throw new Error('InvalidClientTokenId');
  const time = request.headers['x-amz-date'] ?? '';
  const at = Date.parse(time.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'));
  if (!time.startsWith(date!) || !(Math.abs(now - at) < 5 * 60_000)) throw new Error('RequestExpired');
  const signedHeaders = names!.split(';');
  if (!signedHeaders.includes('host') || !signedHeaders.includes('x-amz-date')) throw new Error('SignatureDoesNotMatch: headers');
  for (const name of Object.keys(request.headers)) {
    if (name.startsWith('x-amz-') && !signedHeaders.includes(name)) throw new Error(`SignatureDoesNotMatch: ${name} is not signed`);
  }
  const url = request.url.split('?');
  const canonical = `${request.method}\n${url[0]!.split('/').map(quote).join('/')}\n${
    (url[1] ?? '').split('&').filter(Boolean).map((pair) => (pair.includes('=') ? pair : `${pair}=`)).sort((a, b) => {
      const [x, y] = [a.split('='), b.split('=')] as [string[], string[]];
      return x[0]! < y[0]! ? -1 : x[0]! > y[0]! ? 1 : x[1]! < y[1]! ? -1 : x[1]! > y[1]! ? 1 : 0;
    }).join('&')}\n${
    signedHeaders.map((name) => `${name}:${(request.headers[name] ?? '').trim().replace(/\s+/g, ' ')}\n`).join('')}\n${names}\n${hex(request.body)}`;
  const key = [date!, region!, service!, 'aws4_request'].reduce<string | Buffer>((from, part) => mac(from, part), `AWS4${EXAMPLE_KEYS.secret_access_key}`);
  const expected = mac(key, `AWS4-HMAC-SHA256\n${time}\n${date}/${region}/${service}/aws4_request\n${hex(canonical)}`).toString('hex');
  if (expected !== signature) throw new Error('SignatureDoesNotMatch');
  return { service: service!, region: region!, signedHeaders };
}
