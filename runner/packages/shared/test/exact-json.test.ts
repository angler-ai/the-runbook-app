import { describe, expect, it } from 'vitest';
import {
  approximate, bigintsAsText, parseExact, restoreBigints, stringifyExact, toWire,
} from '../src/exact-json.ts';
import { redactValue } from '../src/redact.ts';

const text = '{"id":1234567890123456789,"negative":-9007199254740993,"safe":42,"ratio":0.5,"large":1e300,' +
  '"list":[9007199254740993,"9007199254740993"],"nested":{"count":18446744073709551615}}';

describe('exact JSON integers', () => {
  it('parses integers past 2^53 as bigints and writes them back digit for digit', () => {
    const value = parseExact(text) as Record<string, unknown>;
    expect(value.id).toBe(1234567890123456789n);
    expect(value.negative).toBe(-9007199254740993n);
    expect(value.safe).toBe(42);
    expect(value.ratio).toBe(0.5);
    // A float stays a float even when it is integral.
    expect(value.large).toBe(1e300);
    expect(value.list).toEqual([9007199254740993n, '9007199254740993']);
    expect(stringifyExact(value)).toBe(text.replace('1e300', '1e+300'));
    // Plain JSON.parse loses the digits that this keeps.
    expect(JSON.stringify(JSON.parse(text))).not.toContain('1234567890123456789');
  });

  it('gives JSON.stringify callers an exact wire form and validators a double', () => {
    const value = parseExact(text);
    expect(JSON.stringify(toWire(value))).toBe(stringifyExact(value));
    expect((approximate(value) as Record<string, unknown>).id).toBe(Number(1234567890123456789n));
  });

  it('carries bigints through a lossy service as text and restores the unchanged ones', () => {
    const value = parseExact('{"id":1234567890123456789,"other":1234567890123456788,"note":"x"}');
    const sent = bigintsAsText(value) as Record<string, unknown>;
    expect(sent.id).toBe('1234567890123456789');
    // The service redacted one of them.
    const returned = JSON.parse(JSON.stringify({ ...sent, other: '[REDACTED]' }));
    expect(restoreBigints(value, returned)).toEqual({ id: 1234567890123456789n, other: '[REDACTED]', note: 'x' });
    // A renamed key or a changed shape keeps the service's answer.
    expect(restoreBigints(value, { renamed: '1234567890123456789' })).toEqual({ renamed: '1234567890123456789' });
    expect(restoreBigints([1n], ['1', '2'])).toEqual(['1', '2']);
  });

  it('redacts a bigint whose digits are a secret and keeps any other unchanged', () => {
    const redact = (value: string) => value === '1234567890123456789' ? '[REDACTED]' : value;
    expect(redactValue({ a: 1234567890123456789n, b: 1234567890123456788n }, redact, 0, true))
      .toEqual({ a: '[REDACTED]', b: 1234567890123456788n });
  });
});

describe('exact integers from the core', () => {
  it('reads a function artifact with its 64-bit inputs intact', async () => {
    const { coreJson } = await import('../src/core-client.ts');
    const { coreClient } = await import('../src/agent/core-client.ts');
    const body = '{"source":"","inputs":{"id":1234567890123456789},"operation":null}';
    const fetch = async () => new Response(body, { status: 200 });
    const client = coreClient((options, method, route, payload) =>
      coreJson({ baseUrl: 'http://core', token: 'token', fetch, ...options }, method, route, payload), 'runner');
    const artifact = await client.functionArtifact('sr_1', { id: 'clm_1', generation: 1 }, new AbortController().signal);
    expect(artifact.inputs).toEqual({ id: 1234567890123456789n });
    // Other routes keep plain JSON numbers.
    const plain = await coreJson<{ inputs: { id: number } }>({ baseUrl: 'http://core', token: 'token', fetch }, 'GET', '/');
    expect(typeof plain.inputs.id).toBe('number');
  });
});
