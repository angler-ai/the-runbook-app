import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { signSigV4 } from '../src/egress/sigv4.ts';

// Computed by botocore's own signer: see runner/scripts/aws-fixtures.py.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/aws-sigv4.json', import.meta.url), 'utf8')) as {
  now: string; access_key_id: string; secret_access_key: string;
  vectors: { name: string; service: string; region: string; method: string; host: string; target: string;
    headers: Record<string, string>; body: string; authorization: string }[];
};
const { access_key_id, secret_access_key } = fixture;

describe('Signature Version 4', () => {
  it.each(fixture.vectors)('signs as botocore does: $name', (vector) => {
    const [path, search] = vector.target.split('?') as [string, string?];
    const headers = new Headers({ ...vector.headers, host: vector.host });
    const query = (search ?? '').split('&').filter(Boolean).map((pair) => {
      const [name, value = ''] = pair.split('=') as [string, string?];
      return [name, value] as const;
    });
    const secrets = signSigV4({ method: vector.method, path, query, headers, body: Buffer.from(vector.body) },
      { access_key_id, secret_access_key }, vector.service, vector.region, new Date(fixture.now));
    expect(headers.get('authorization')).toBe(vector.authorization);
    expect(headers.get('x-amz-date')).toBe('20150830T123600Z');
    expect(secrets).toContain(/Signature=(\w+)$/.exec(vector.authorization)![1]);
  });

  it('collapses spaces in signed header values', () => {
    const sign = (value: string) => {
      const headers = new Headers({ host: 'iam.amazonaws.com', 'if-match': value });
      signSigV4({ method: 'GET', path: '/', query: [], headers, body: Buffer.alloc(0) }, { access_key_id, secret_access_key },
        'iam', 'us-east-1', new Date(fixture.now));
      return headers.get('authorization');
    };
    expect(sign('a   b')).toBe(sign('a b'));
  });

  it('replaces a signature the caller left in', () => {
    const headers = new Headers({ host: 'iam.amazonaws.com', authorization: 'AWS4-HMAC-SHA256 Credential=evil', 'x-amz-date': '19990101T000000Z' });
    signSigV4({ method: 'GET', path: '/', query: [], headers, body: Buffer.alloc(0) }, { access_key_id, secret_access_key },
      'iam', 'us-east-1', new Date(fixture.now));
    expect(headers.get('authorization')).toBe(fixture.vectors[0]!.authorization);
  });
});
