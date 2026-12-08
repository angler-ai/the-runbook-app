import { expect, test } from 'vitest';
import { insertBodyAuth } from '../src/egress/body-auth.ts';

const placement = {
  kind: 'json_body' as const, origin: 'https://example.com', method: 'POST', path: '/events',
  pointer: '/auth/key', response_fields: {},
};

test.each([
  ['caller value', { auth: { key: 'untrusted' } }],
  ['caller placeholder', { auth: { key: 'runbook_secret_placeholder' } }],
  ['non-object parent', { auth: 'untrusted' }],
  ['missing template parent', {}],
])('body auth insertion denies a %s', (_case, body) => {
  expect(() => insertBodyAuth(Buffer.from(JSON.stringify(body)), placement, 'vault-value')).toThrow('egress denied');
});
