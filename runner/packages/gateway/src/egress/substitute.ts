// Placeholder substitution for `secret` credentials on the sandbox proxy.
//
// The sandbox gets a random placeholder per credential variable. On a request
// through the sandbox's TLS-intercepting listener, the gateway finds each
// known placeholder in the request headers (including HTTP Basic
// credentials), the request target (path and query string) and the body,
// and replaces it with the released value, encoded for where it sits. A
// placeholder in a request to a host the credential does not declare, or
// one whose credential has no live release (revoked, expired, not allowed
// for this step), blocks the request.
//
// Nothing here logs, throws or returns the value: errors are fixed.
import { randomBytes } from 'node:crypto';
import { CREDENTIAL_PLACEHOLDER_PREFIX } from '@runbook/runner-shared/credential-source';

/** Request bodies are read up to this size, and all of a body that size is scanned. */
export const MAX_SUBSTITUTION_BODY_BYTES = 2 * 1024 * 1024;

/** 24 random bytes: unguessable, unrelated to the value, and safe in URLs, JSON, forms and headers. */
export function newPlaceholder(): string {
  return `${CREDENTIAL_PLACEHOLDER_PREFIX}${randomBytes(24).toString('hex')}`;
}

export interface SecretRelease {
  value: string;
  hosts: readonly string[];
}

export interface SubstitutionRequest {
  host: string;
  /** The request target: path and query string. */
  target: string;
  headers: Headers;
  body: Buffer;
}

export type Substitution =
  | { ok: true; target: string; body: Buffer }
  | { ok: false; credential_id: string };

const BASIC = /^basic[ \t]+([A-Za-z0-9+/]+={0,2})[ \t]*$/i;

function decodedBasic(value: string): string | undefined {
  const match = BASIC.exec(value);
  return match ? Buffer.from(match[1]!, 'base64').toString('utf8') : undefined;
}

function replaceAll(text: string, from: string, to: string): string {
  return text.split(from).join(to);
}

function replaceBytes(body: Buffer, from: Buffer, to: Buffer): Buffer {
  const chunks: Buffer[] = [];
  let start = 0;
  for (let match = body.indexOf(from); match !== -1; match = body.indexOf(from, start)) {
    chunks.push(body.subarray(start, match), to);
    start = match + from.length;
  }
  return chunks.length ? Buffer.concat([...chunks, body.subarray(start)]) : body;
}

/** How the value is written into a body of this content type. */
function bodyEncoding(contentType: string | null): (value: string) => string {
  const type = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  if (type === 'application/json' || type.endsWith('+json')) return (value) => JSON.stringify(value).slice(1, -1);
  if (type === 'application/x-www-form-urlencoded') return encodeURIComponent;
  return (value) => value;
}

/**
 * Replaces the placeholders found in a request. `placeholders` maps each
 * placeholder this sandbox holds to its credential ID; `secrets` holds the
 * releases this step may use, by credential ID. Mutates `headers`.
 */
export function substituteSecrets(
  request: SubstitutionRequest,
  placeholders: ReadonlyMap<string, string>,
  secrets: ReadonlyMap<string, SecretRelease>,
): Substitution {
  if (!placeholders.size) return { ok: true, target: request.target, body: request.body };
  if (request.body.length > MAX_SUBSTITUTION_BODY_BYTES) throw new RangeError('request body too large');
  const headerValues = [...request.headers].map(([name, value]) => ({ name, value, basic: name === 'authorization' ? decodedBasic(value) : undefined }));
  const present = [...placeholders].filter(([placeholder]) =>
    request.target.includes(placeholder) || request.body.includes(placeholder) ||
    headerValues.some(({ value, basic }) => value.includes(placeholder) || basic?.includes(placeholder)));
  if (!present.length) return { ok: true, target: request.target, body: request.body };

  const active: [string, SecretRelease][] = [];
  for (const [placeholder, credentialId] of present) {
    const release = secrets.get(credentialId);
    if (!release || !release.hosts.includes(request.host)) return { ok: false, credential_id: credentialId };
    active.push([placeholder, release]);
  }

  for (const { name, value, basic } of headerValues) {
    let next = value;
    if (basic !== undefined && active.some(([placeholder]) => basic.includes(placeholder))) {
      const decoded = active.reduce((text, [placeholder, release]) => replaceAll(text, placeholder, release.value), basic);
      next = `Basic ${Buffer.from(decoded, 'utf8').toString('base64')}`;
    }
    next = active.reduce((text, [placeholder, release]) => replaceAll(text, placeholder, release.value), next);
    if (next === value) continue;
    // A value that can't be a header value is refused, never sent in part.
    if (/[\0\r\n]/.test(next)) throw new RangeError('invalid header value');
    request.headers.set(name, next);
  }
  const target = active.reduce((text, [placeholder, release]) => replaceAll(text, placeholder, encodeURIComponent(release.value)), request.target);
  const encode = bodyEncoding(request.headers.get('content-type'));
  const body = active.reduce((bytes, [placeholder, release]) =>
    replaceBytes(bytes, Buffer.from(placeholder), Buffer.from(encode(release.value), 'utf8')), request.body);
  return { ok: true, target, body };
}
