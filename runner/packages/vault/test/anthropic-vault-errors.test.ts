import { expect, it, vi } from 'vitest';
import type pg from 'pg';
import { captureLogs, createLogger } from '@runbook/runner-shared/log';
import { AnthropicVaultService } from '../src/anthropic-vaults.ts';
import type { SecretStore } from '../src/secrets.ts';

const secret = 'private diagnostic text';
const fetchFailed = (code: string) => new TypeError(secret, { cause: Object.assign(new Error(secret), { code }) });

it.each([
  { error: fetchFailed('ENOTFOUND'), errorClass: 'APIConnectionError', reason: 'ENOTFOUND' },
  { error: new DOMException(secret, 'AbortError'), errorClass: 'APIConnectionTimeoutError', reason: 'timeout' },
  { error: fetchFailed(secret), errorClass: 'APIConnectionError', reason: undefined },
])('logs only safe transport diagnostics for $errorClass ($reason)', async ({ error, errorClass, reason }) => {
  const service = new AnthropicVaultService({
    pool: {
      query: vi.fn().mockResolvedValue({ rows: [
        { type: 'anthropic-google-cloud', project_id: 'example-project', workspace_id: 'wrkspc_fixture' },
      ] }),
    } as unknown as pg.Pool,
    secrets: {} as SecretStore,
    orgId: 'org_fixture',
    now: () => new Date(),
    log: createLogger(`vault-${reason ?? 'unknown'}`),
    platform: {
      tokenProvider: async () => 'fake-google-token',
      fetch: vi.fn().mockRejectedValue(error),
    },
  });

  const logs = captureLogs();
  try {
    await expect(service.list('prov_fixture')).rejects.toMatchObject({
      status: 502, code: 'anthropic.vault_unavailable',
    });
    const [line] = logs.lines;
    expect(line).toBeDefined();
    const entry = JSON.parse(line!);
    expect(entry).toMatchObject({ message: 'anthropic vault call failed', error_class: errorClass });
    expect(entry.reason).toBe(reason);
    expect(logs.text()).not.toContain(secret);
  } finally {
    logs.restore();
  }
});
