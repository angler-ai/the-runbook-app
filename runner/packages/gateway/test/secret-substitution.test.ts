// `secret` credentials: placeholders the gateway makes for a sandbox, their
// substitution on requests to the declared hosts, and the real value that a
// project admin can opt into for the sandbox environment.
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import type { EgressPolicy, MaterialPush } from '@runbook/runner-shared/contracts/internal';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { sandboxListener, type EgressAudit } from '../src/egress/listener.ts';
import { auditAccepted, sandboxRoute } from '../src/egress/route.ts';
import { MAX_SUBSTITUTION_BODY_BYTES, newPlaceholder, substituteSecrets, type SecretRelease } from '../src/egress/substitute.ts';
import { MaterialStore } from '../src/material.ts';

const VALUE = 'p@ss w0rd&="quoted"/+';
const HOST = 'api.example';
const placeholder = newPlaceholder();
const placeholders = new Map([[placeholder, 'cred_secret']]);
const secrets = new Map<string, SecretRelease>([['cred_secret', { value: VALUE, hosts: [HOST] }]]);

function request(target: string, headers: Record<string, string> = {}, body = '') {
  return { host: HOST, target, headers: new Headers(headers), body: Buffer.from(body) };
}

describe('placeholder substitution', () => {
  it('makes a random placeholder that is not derived from anything', () => {
    expect(placeholder).toMatch(/^rb-placeholder-[0-9a-f]{48}$/);
    expect(newPlaceholder()).not.toBe(placeholder);
  });

  it('replaces the placeholder in a header', () => {
    const input = request('/v1', { authorization: `Bearer ${placeholder}`, 'x-other': 'keep' });
    expect(substituteSecrets(input, placeholders, secrets)).toMatchObject({ ok: true, target: '/v1' });
    expect(input.headers.get('authorization')).toBe(`Bearer ${VALUE}`);
    expect(input.headers.get('x-other')).toBe('keep');
  });

  it('replaces the placeholder inside HTTP Basic credentials and re-encodes them', () => {
    const basic = Buffer.from(`service-user:${placeholder}`).toString('base64');
    const input = request('/', { authorization: `Basic ${basic}` });
    expect(substituteSecrets(input, placeholders, secrets).ok).toBe(true);
    const sent = input.headers.get('authorization')!;
    expect(sent).toMatch(/^Basic [A-Za-z0-9+/]+=*$/);
    expect(Buffer.from(sent.slice(6), 'base64').toString('utf8')).toBe(`service-user:${VALUE}`);
  });

  it('replaces the placeholder in the query string, percent-encoded', () => {
    const result = substituteSecrets(request(`/search?q=x&token=${placeholder}`), placeholders, secrets);
    expect(result).toMatchObject({ ok: true, target: `/search?q=x&token=${encodeURIComponent(VALUE)}` });
    const url = new URL(`https://${HOST}${(result as { target: string }).target}`);
    expect(url.searchParams.get('token')).toBe(VALUE);
  });

  it('replaces the placeholder in a JSON body as a JSON string', () => {
    const input = request('/', { 'content-type': 'application/json; charset=utf-8' },
      JSON.stringify({ password: placeholder, note: 'x' }));
    const result = substituteSecrets(input, placeholders, secrets);
    expect(result.ok).toBe(true);
    expect(JSON.parse((result as { body: Buffer }).body.toString())).toEqual({ password: VALUE, note: 'x' });
  });

  it('replaces the placeholder in a form body, form-encoded', () => {
    const input = request('/', { 'content-type': 'application/x-www-form-urlencoded' },
      `user=svc&password=${placeholder}`);
    const result = substituteSecrets(input, placeholders, secrets);
    expect(result.ok).toBe(true);
    expect(new URLSearchParams((result as { body: Buffer }).body.toString()).get('password')).toBe(VALUE);
  });

  it('replaces the placeholder in a text body as is', () => {
    const input = request('/', { 'content-type': 'text/plain' }, `token ${placeholder} and ${placeholder}`);
    const result = substituteSecrets(input, placeholders, secrets);
    expect((result as { body: Buffer }).body.toString()).toBe(`token ${VALUE} and ${VALUE}`);
  });

  it('blocks a placeholder sent to a host the secret does not declare', () => {
    for (const input of [
      request('/', { authorization: `Bearer ${placeholder}` }),
      request(`/?t=${placeholder}`),
      request('/', { authorization: `Basic ${Buffer.from(`u:${placeholder}`).toString('base64')}` }),
      request('/', {}, placeholder),
    ]) {
      const elsewhere = { ...input, host: 'other.example' };
      expect(substituteSecrets(elsewhere, placeholders, secrets)).toEqual({ ok: false, credential_id: 'cred_secret' });
    }
  });

  it('blocks a placeholder whose credential has no live release, as after revocation', () => {
    const input = request(`/?t=${placeholder}`);
    expect(substituteSecrets(input, placeholders, new Map())).toEqual({ ok: false, credential_id: 'cred_secret' });
  });

  it('leaves requests without a placeholder alone', () => {
    const input = request('/x?y=1', { authorization: 'Bearer caller' }, 'body');
    const result = substituteSecrets(input, placeholders, secrets);
    expect(result).toEqual({ ok: true, target: '/x?y=1', body: Buffer.from('body') });
    expect(input.headers.get('authorization')).toBe('Bearer caller');
  });

  it('refuses a value that cannot be a header value instead of sending part of it', () => {
    const multiline = new Map([['cred_secret', { value: 'line1\r\nInjected: yes', hosts: [HOST] }]]);
    expect(() => substituteSecrets(request('/', { authorization: `Bearer ${placeholder}` }), placeholders, multiline))
      .toThrow('invalid header value');
  });

  it('bounds the body it scans', () => {
    const input = request('/', {}, '');
    input.body = Buffer.alloc(MAX_SUBSTITUTION_BODY_BYTES + 1);
    expect(() => substituteSecrets(input, placeholders, secrets)).toThrow(RangeError);
  });
});

describe('sandbox credential variables', () => {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    destructive: true, network: null, model_profile: null, max_tokens: null, timeout_ms: null, step_deadline_ms: null,
    connections: null, iss: 'https://core.example', aud: 'runner:r', sub: 'step', kind: 'capability', claim_id: 'claim',
    generation: 1, runner_id: 'r', group_id: 'g', project_id: 'p', agent_id: 'a', agent_version: 'v',
    iat: now, exp: now + 300, jti: 'capability',
  } as unknown as GrantClaims;
  const release: MaterialPush = {
    release_id: 'rel_1', step_run_id: 'step', claim_id: 'claim', generation: 1, runner_id: 'r',
    credential_id: 'cred_secret', delivery: 'proxy',
    binding: { hosts: [HOST], test: { method: 'GET', path: '/' }, groups: 'all' },
    material: { fields: { value: VALUE } }, expires_at: new Date(Date.now() + 120_000).toISOString(),
  };
  const policy = (envValues?: string[]): EgressPolicy => ({
    layers: [], destructive: true, credentialLabels: { cred_secret: 'destructive' }, ...(envValues && { envValues }),
  });
  const listeners: { close(): void }[] = [];
  afterEach(() => {
    for (const listener of listeners.splice(0)) listener.close();
  });
  async function open(store: MaterialStore, current: EgressPolicy, value: boolean, audit?: EgressAudit) {
    const listener = await sandboxListener({
      claims, store, layers: [], policy: async () => current, listenHost: '127.0.0.1', publicHost: '127.0.0.1',
      variables: [{ name: 'DATABASE_PASSWORD', credential_id: 'cred_secret', value, substitute: true }], audit,
    });
    listeners.push(listener);
    return listener;
  }

  it('never issues a placeholder for a hostless secret', async () => {
    const store = new MaterialStore();
    store.put({ ...release, binding: { ...release.binding, hosts: [] } });
    const audit = vi.fn<EgressAudit>(async () => undefined);
    expect((await open(store, policy(['cred_secret']), false, audit)).env).toEqual({});
    expect((await open(store, policy(), true, audit)).env).toEqual({});
    expect(audit).not.toHaveBeenCalled();
    expect((await open(store, policy(['cred_secret']), true, audit)).env.DATABASE_PASSWORD).toBe(VALUE);
  });

  it('audits a file delivery with its path and never falls back to a placeholder', async () => {
    const store = new MaterialStore();
    store.put(release);
    const audit = vi.fn<EgressAudit>(async () => undefined);
    const file = { file: '/run/secrets/password', mode: '0400' as const };
    const create = async (current: EgressPolicy) => {
      const listener = await sandboxListener({
        claims, store, layers: [], policy: async () => current, listenHost: '127.0.0.1', publicHost: '127.0.0.1',
        variables: [{ name: 'FILE', credential_id: 'cred_secret', value: true, substitute: true, placeholder: false, file }],
        audit,
      });
      listeners.push(listener);
      return listener.env;
    };
    expect(await create(policy())).toEqual({});
    expect(audit).not.toHaveBeenCalled();
    expect(await create(policy(['cred_secret']))).toEqual({ FILE: VALUE });
    expect(audit).toHaveBeenCalledWith('credential.env_injected', 'cred_secret', { variable: 'FILE', file: file.file });
  });

  it('gives the sandbox a placeholder by default', async () => {
    const store = new MaterialStore();
    store.put(release);
    const audit = vi.fn<EgressAudit>(async () => undefined);
    const { env } = await open(store, policy(['cred_secret']), false, audit);
    expect(env.DATABASE_PASSWORD).toMatch(/^rb-placeholder-[0-9a-f]{48}$/);
    expect(audit).not.toHaveBeenCalled();
    const other = await open(store, policy(), false, audit);
    expect(other.env.DATABASE_PASSWORD).not.toBe(env.DATABASE_PASSWORD);
  });

  it('puts the real value in the environment only when the policy allows it, and audits it without the value', async () => {
    const store = new MaterialStore();
    store.put(release);
    const audit = vi.fn<EgressAudit>(async () => undefined);
    const { env } = await open(store, policy(['cred_secret']), true, audit);
    expect(env.DATABASE_PASSWORD).toBe(VALUE);
    expect(audit).toHaveBeenCalledWith('credential.env_injected', 'cred_secret', { variable: 'DATABASE_PASSWORD' });
    expect(JSON.stringify(audit.mock.calls)).not.toContain(VALUE);
  });

  it('refuses the real value unless a project admin enabled it for the binding', async () => {
    const store = new MaterialStore();
    store.put(release);
    const audit = vi.fn<EgressAudit>(async () => undefined);
    // sandbox-ctl asked for the value, but the agent version does not allow it.
    const { env } = await open(store, policy(), true, audit);
    expect(env.DATABASE_PASSWORD).toMatch(/^rb-placeholder-/);
    expect(audit).not.toHaveBeenCalled();
  });

  it('stops injecting the value once the credential is revoked', async () => {
    const store = new MaterialStore();
    store.put(release);
    store.revokeCredential('cred_secret');
    const audit = vi.fn<EgressAudit>(async () => undefined);
    const { env } = await open(store, policy(['cred_secret']), true, audit);
    expect(env.DATABASE_PASSWORD).toMatch(/^rb-placeholder-/);
    expect(audit).not.toHaveBeenCalled();
    expect(() => store.put(release)).toThrow('credential revoked');
  });

  it('does not inject a value it cannot audit', async () => {
    const store = new MaterialStore();
    store.put(release);
    await expect(open(store, policy(['cred_secret']), true, async () => {
      throw new Error('audit unavailable');
    })).rejects.toThrow('audit unavailable');
    const { env } = await open(store, policy(['cred_secret']), true);
    expect(env.DATABASE_PASSWORD).toMatch(/^rb-placeholder-/);
  });
});

describe('sandbox listener route', () => {
  it('lets a write go ahead only when an older API does not know the write mark', () => {
    expect(auditAccepted({ ok: true, status: 204 }, 'credential.write_risk')).toBe(true);
    expect(auditAccepted({ ok: false, status: 400 }, 'credential.write_risk')).toBe(true);
    expect(auditAccepted({ ok: false, status: 503 }, 'credential.write_risk')).toBe(false);
    expect(auditAccepted({ ok: false, status: 400 }, 'credential.request_admitted')).toBe(false);
  });

  it('validates the requested variables and returns them only to the creating call', async () => {
    const claims = { runner_id: 'runner', sub: 'step', claim_id: 'claim', generation: 1, kind: 'capability',
      exp: Math.floor(Date.now() / 1000) + 600 } as GrantClaims;
    const sandbox_id = 'rb-' + createHash('sha256').update(JSON.stringify(['runner', 'step', 'claim', 1])).digest('hex');
    const config = { role: 'gateway' as const, urls: { api: 'https://api.example' }, outboundTokens: { api: 'token' },
      inboundTokens: {}, listen: { host: '127.0.0.1', port: 0 } };
    vi.stubGlobal('fetch', async () => Response.json({ layers: [{}, {}, {}], destructive: false, credentialLabels: {} }));
    const listeners = sandboxRoute(config, { verifyCapability: async () => claims }, new MaterialStore(), '127.0.0.1');
    const create = (variables: unknown) => listeners.routes[0]!.handle({
      caller: 'sandbox-ctl', params: {}, body: { capability: 'valid', sandbox_id, variables },
    });
    try {
      for (const variables of [
        [{ name: 'lower', credential_id: 'c', value: false, substitute: true }],
        [{ name: 'A', credential_id: 'c', value: 'yes', substitute: true }],
        [{ name: 'A', credential_id: 'c', value: false, substitute: true, extra: 1 }],
        [{ name: 'A', credential_id: 'c', value: false, substitute: true }, { name: 'A', credential_id: 'd', value: false, substitute: true }],
        'A',
      ]) await expect(create(variables)).rejects.toMatchObject({ status: 400 });
      const created = await create([{ name: 'API_TOKEN', credential_id: 'cred', value: true, substitute: true }]);
      const body = created.body as { env: Record<string, string> };
      expect(body.env.API_TOKEN).toMatch(/^rb-placeholder-/);
    } finally {
      listeners.close();
      vi.unstubAllGlobals();
    }
  });
});
