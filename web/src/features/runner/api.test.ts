import { afterEach, expect, test, vi } from 'vitest';
import { runnerError, runnerRequest, runnerVaultIdentity } from './api';

afterEach(() => vi.unstubAllGlobals());

test('the runner proxy keeps its full path and query and sends CSRF on reads and writes', async () => {
  const fetch = vi.fn(async (request: Request) => {
    expect(request.headers.get('X-Runbook-CSRF')).toBe('1');
    return Response.json({ items: [] });
  });
  vi.stubGlobal('fetch', fetch);
  await expect(runnerRequest('ri_1', '/credentials?presets=true')).resolves.toEqual({ items: [] });
  await runnerRequest('ri_1', '/credentials/cred_1', 'PATCH', { name: 'Updated' });
  expect(fetch.mock.calls[0]?.[0].url).toContain(
    '/v1/runners/ri_1/proxy/runner/v1/credentials?presets=true',
  );
  const patch = fetch.mock.calls[1]?.[0];
  expect(patch?.url).toContain('/v1/runners/ri_1/proxy/runner/v1/credentials/cred_1');
  expect(patch?.method).toBe('PATCH');
  expect(await patch?.json()).toEqual({ name: 'Updated' });
});

test('a missing vault identity tells the operator who can enroll it', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({ install_id: 'ri_1', status: 'online', runners: [], groups: [] }),
    ),
  );
  await expect(runnerVaultIdentity('org_1', 'ri_1').catch(runnerError)).resolves.toContain(
    'Ask an organization owner to register the vault identity',
  );
});

test('a revoked credential conflict tells the operator to re-create it', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        { error: { code: 'credential.revoked', message: 'The credential is revoked.' } },
        { status: 409 },
      ),
    ),
  );
  await expect(
    runnerRequest('ri_1', '/credentials/cred_1/test', 'POST').catch(runnerError),
  ).resolves.toBe('The credential is revoked. Re-create it to use it again.');
});

test('reports a server fault with the request ID and leaves validation errors specific', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 'internal', message: 'internal error' } },
          { status: 500, headers: { 'X-Request-ID': 'request-fixture' } },
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: 'environment.invalid',
              message: 'setup_timeout_s must be between 1 and 600',
            },
          },
          { status: 422 },
        ),
      ),
  );
  await expect(
    runnerRequest('ri_1', '/environments/env_1', 'PATCH', {}).catch(runnerError),
  ).resolves.toBe('The runner could not complete this operation. Request ID: request-fixture.');
  await expect(
    runnerRequest('ri_1', '/environments/env_1', 'PATCH', {}).catch(runnerError),
  ).resolves.toBe('setup_timeout_s must be between 1 and 600');
});

test('explains an Anthropic vault upstream failure and keeps its request ID', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        { error: { code: 'anthropic.vault_unavailable', message: 'Upstream diagnostic details' } },
        { status: 502, headers: { 'X-Request-ID': 'request-fixture' } },
      ),
    ),
  );
  await expect(
    runnerRequest('ri_1', '/anthropic/vaults?provider_id=prov').catch(runnerError),
  ).resolves.toBe(
    'The runner could not reach Anthropic’s vault service. Check the runner’s network and Anthropic provider credentials. Request ID: request-fixture.',
  );
});

test('vault guard conflicts explain what stays fixed and what to do', async () => {
  const conflict = (code: string) =>
    vi.fn(async () => Response.json({ error: { code, message: 'terse' } }, { status: 409 }));
  // A provider whose vaults or vault credentials are still at Anthropic keeps its workspace.
  vi.stubGlobal('fetch', conflict('provider.anthropic_vault_in_use'));
  const provider = await runnerRequest('ri_1', '/providers/prov', 'PATCH', {}).catch(runnerError);
  expect(provider).toMatch(/workspace, endpoint and project stay as they are/);
  expect(provider).toMatch(/replace its Claude API key with another key from the same workspace/);
  // A write that may have left a copy freezes the credential's project, URL and hosts.
  vi.stubGlobal('fetch', conflict('credential.anthropic_vault_write_pending'));
  const credential = await runnerRequest('ri_1', '/credentials/cred_1', 'PATCH', {}).catch(
    runnerError,
  );
  expect(credential).toMatch(/project, URL and hosts stay as they are/);
  expect(credential).toMatch(
    /Enter the secret again under Rotate and save, or revoke the credential/,
  );
});
