// `secret` (generic secret): one stored value with no fixed header shape.
// The sandbox gets a placeholder, and the gateway replaces the placeholder
// with the value wherever it appears in a request to the bound hosts
// (headers, HTTP Basic credentials, the query string and the body), using
// `proxy` delivery. A project admin can instead put the real value into the
// sandbox environment for one agent (`env_value` on its binding).
//
// The binding is the hosts, the test request (method and path, sent to the
// first host) and the allowed groups. A `{}` in the test path is where Test
// puts the value; without one, Test sends no value at all.
import { VaultError } from '../errors.ts';
import type { CredentialTypeImpl } from './index.ts';
import { canonicalGroups, checkManagedTest, type Groups, hosts, invalid, record } from './common.ts';

interface TestRequestSpec {
  method: 'GET' | 'HEAD';
  path: string;
}

/** A path on the host: starts with one `/`, visible ASCII only, no fragment. */
const TEST_PATH = /^\/(?!\/)[\x21-\x22\x24-\x7e]*$/;

function testSpec(value: unknown): TestRequestSpec {
  if (value === undefined || value === null) return { method: 'GET', path: '/' };
  const t = record(value);
  const method = t.method ?? 'GET';
  if (method !== 'GET' && method !== 'HEAD') throw invalid('test.method must be GET or HEAD');
  const path = t.path ?? '/';
  if (typeof path !== 'string' || path.length > 512 || !TEST_PATH.test(path)) {
    throw invalid('test.path must be a path on the host (starting with /)');
  }
  if (path.split('{}').length > 2) throw invalid('test.path may contain {} at most once');
  return { method, path };
}

export const secret: CredentialTypeImpl = {
  type: 'secret',
  secretFields: ['value'],
  deliveries: ['proxy'],
  binding(config: unknown, groups: Groups) {
    const c = record(config);
    return {
      hosts: c.hosts === undefined || (Array.isArray(c.hosts) && !c.hosts.length) ? [] : hosts(c.hosts, 'hosts'),
      test: testSpec(c.test),
      groups: canonicalGroups(groups),
    };
  },
  testRequest(binding, config) {
    const bound = binding.test as TestRequestSpec | undefined;
    const asked = testSpec(record(config).test);
    if (!bound || bound.method !== asked.method || bound.path !== asked.path) {
      throw new VaultError(409, 'vault.binding_mismatch', 'the credential destination changed; enter the secret again');
    }
    checkManagedTest(binding, config, bound);
    const first = (binding.hosts as string[])[0];
    if (!first) throw new VaultError(422, 'credential.test_unavailable', 'a secret without hosts cannot be tested');
    return { method: bound.method, url: `https://${first}${bound.path}` };
  },
};
