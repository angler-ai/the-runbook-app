// @vitest-environment jsdom
// Credentials stored in an Anthropic vault (design §6.6): the storage choice
// under the Anthropic runner, what a written credential shows, and the
// vault's refusals.
import type * as apiModule from './api';
import type * as sealModule from './seal';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { ApiError } from '../../api/client';
import { expectNoAxeViolations } from '../../test/axe';
import { Credentials, type Credential } from './Credentials';
import { RunnerRootContext, type RunnerRoot } from './roots';

const { request, mutate, seal, receipt, reads } = vi.hoisted(() => ({
  request: vi.fn(),
  mutate: vi.fn(),
  seal: vi.fn(),
  receipt: vi.fn(),
  reads: { credentials: [] as unknown[], vaultsFail: false, role: 'admin' },
}));
vi.mock('../execution/hooks', () => ({ useMyProjectRole: () => reads.role }));
vi.mock('./api', async (original) => ({
  ...(await original<typeof apiModule>()),
  useRunnerQuery: (_status: unknown, path: string) =>
    path.startsWith('/anthropic/vaults') && reads.vaultsFail
      ? { error: new Error('The vault process is unavailable.') }
      : {
          data: path.startsWith('/anthropic/vaults')
            ? {
                items: [
                  {
                    id: 'vlt_marketing',
                    name: 'marketing-prod',
                    display_name: 'runbook-project_sample-marketing-prod',
                    kind: 'owned',
                    linked: true,
                    project_id: 'project_sample',
                    projects: [],
                    credential_count: 4,
                    credentials: [],
                  },
                ],
              }
            : path === '/providers'
              ? {
                  items: [
                    { id: 'prov_native', name: 'Vertex', type: 'vertex' },
                    { id: 'prov_claude', name: 'Claude API', type: 'anthropic-api' },
                  ],
                }
              : { items: reads.credentials },
        },
  useRunnerMutation: () => ({ isPending: false, mutateAsync: mutate }),
  runnerRequest: request,
  runnerVaultIdentity: vi.fn(async () => 'trusted-key'),
}));
vi.mock('./seal', async (original) => ({
  ...(await original<typeof sealModule>()),
  saveCredentialSecrets: seal,
  verifyCredentialReceipt: receipt,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  reads.credentials = [];
  reads.vaultsFail = false;
  reads.role = 'admin';
});

const projects = [
  { id: 'project_sample', slug: 'operations', title: 'Operations' },
  { id: 'project_other', slug: 'marketing', title: 'Marketing' },
];
const group = (id: string, kind: string) => ({
  id,
  name: id,
  kind,
  all_projects: false,
  projects: [],
});
const anthropic: RunnerRoot = {
  key: 'group_claude',
  kind: 'anthropic',
  title: 'Anthropic (Claude API)',
  group: group('group_claude', 'anthropic') as RunnerRoot['group'],
  runners: [],
};
const native: RunnerRoot = {
  key: 'group_native',
  kind: 'native',
  title: 'Runbook Runner',
  group: group('group_native', 'native') as RunnerRoot['group'],
  runners: [],
};

function open(root: RunnerRoot, roots: RunnerRoot[] = [native, anthropic]) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RunnerRootContext.Provider value={{ root, roots }}>
        <Credentials
          status={{
            status: 'online',
            install_id: 'install',
            groups: roots.map(({ group }) => group),
            runners: [],
          }}
          org="org"
          editable
          projects={projects}
        />
      </RunnerRootContext.Provider>
    </QueryClientProvider>,
  );
}

const vaultMcp = {
  id: 'vault_mcp',
  name: 'CRM bearer',
  type: 'mcp-bearer',
  status: 'active',
  delivery: [],
  label: 'write',
  groups: ['group_claude'],
  sharing: { projects: ['project_sample'] },
  config: { url: 'https://crm.example.test/mcp' },
  secret_meta: { token: { version: 1 } },
  storage: 'anthropic_vault',
  provider_id: 'prov_claude',
  anthropic_vault_name: 'marketing-prod',
  anthropic_vault_id: 'vlt_marketing',
  anthropic_credential_id: 'vcrd_01Example',
  anthropic_tools_status: 'discovered',
  anthropic_tools: [{ name: 'search' }, { name: 'update_contact' }],
} satisfies Credential;
const vaultSecret = {
  ...vaultMcp,
  id: 'vault_secret',
  name: 'Rates key',
  type: 'secret',
  config: { hosts: ['rates.example.test'] },
  anthropic_secret_name: 'RATES_KEY',
  anthropic_tools_status: null,
  anthropic_tools: null,
} satisfies Credential;

function vaultError(code: string, status = 409) {
  return new ApiError({ status, code, body: { error: { code, message: 'terse' } } });
}

test('credential_storage_choice_only_under_anthropic', async () => {
  open(native);
  fireEvent.click(screen.getByRole('button', { name: 'Add credential' }));
  fireEvent.change(screen.getByLabelText('Credential type'), { target: { value: 'secret' } });
  expect(screen.queryByLabelText('Storage')).toBeNull();
  cleanup();

  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'Add credential' }));
  fireEvent.change(screen.getByLabelText('Credential type'), { target: { value: 'secret' } });
  const storage = screen.getByLabelText('Storage');
  expect(within(storage).getByRole('option', { name: 'Runbook (our vault)' })).toBeVisible();
  expect(within(storage).getByRole('option', { name: 'Anthropic vault' })).toBeVisible();
  fireEvent.change(storage, { target: { value: 'anthropic_vault' } });
  // Only Claude providers can hold a vault; exactly one project; the project's vaults.
  const provider = screen.getByLabelText('Anthropic provider');
  expect(within(provider).queryByRole('option', { name: 'Vertex' })).toBeNull();
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'project_sample' } });
  const vault = screen.getByLabelText('Vault');
  expect(within(vault).getByRole('option', { name: 'default' })).toBeVisible();
  expect(within(vault).getByRole('option', { name: /marketing-prod/ })).toBeVisible();
  fireEvent.change(vault, { target: { value: 'marketing-prod' } });
  // Sharing follows from the vault's project, and the Runbook-only options are gone.
  expect(screen.queryByRole('group', { name: /Shared with/ })).toBeNull();
  expect(screen.queryByLabelText('Secret source')).toBeNull();
  expect(screen.queryByLabelText('Test path')).toBeNull();
  expect(screen.queryByText(/Also allow Runbook Runner/)).toBeNull();
  await expectNoAxeViolations(document.body);

  request.mockResolvedValueOnce({ ...vaultSecret, anthropic_credential_id: null });
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Rates key' } });
  fireEvent.change(screen.getByLabelText('Hosts'), { target: { value: 'rates.example.test' } });
  fireEvent.change(screen.getByLabelText('Environment variable name'), {
    target: { value: 'RATES_KEY' },
  });
  fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'fixture-value' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save credential' }));
  await waitFor(() => expect(seal).toHaveBeenCalled());
  const [, path, method, body] = request.mock.calls[0]!;
  expect([path, method]).toEqual(['/credentials', 'POST']);
  expect(body).toMatchObject({
    name: 'Rates key',
    type: 'secret',
    config: { hosts: ['rates.example.test'] },
    groups: ['group_claude'],
    sharing: { projects: ['project_sample'] },
    storage: 'anthropic_vault',
    provider_id: 'prov_claude',
    vault_name: 'marketing-prod',
    secret_name: 'RATES_KEY',
    inject_body: false,
  });
  expect(JSON.stringify(request.mock.calls)).not.toContain('fixture-value');
  // The value goes through the sealed path only.
  expect(seal.mock.calls[0]![3]).toEqual({ value: 'fixture-value' });
  expect(await screen.findByText('Credential saved.')).toBeVisible();
});

test('hostless Anthropic secret requires a project admin acknowledgment', async () => {
  reads.role = 'editor';
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'Add credential' }));
  fireEvent.change(screen.getByLabelText('Credential type'), { target: { value: 'secret' } });
  fireEvent.change(screen.getByLabelText('Storage'), { target: { value: 'anthropic_vault' } });
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'project_sample' } });
  const ack = screen.getByRole('checkbox', { name: /I acknowledge/ });
  const save = screen.getByRole('button', { name: 'Save credential' });
  expect(screen.getByText(/This exposes the value to the agent/)).toBeVisible();
  expect(screen.getByText(/Only an admin of the vault’s project/)).toBeVisible();
  expect(ack).toBeDisabled();
  expect(save).toBeDisabled();

  reads.role = 'admin';
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'project_other' } });
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Rates key' } });
  fireEvent.change(screen.getByLabelText('Environment variable name'), {
    target: { value: 'RATES_KEY' },
  });
  fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'fixture-value' } });
  expect(ack).toBeEnabled();
  expect(save).toBeDisabled();
  fireEvent.click(ack);
  expect(save).toBeEnabled();
  request.mockResolvedValueOnce({ ...vaultSecret, anthropic_credential_id: null });
  fireEvent.click(save);
  await waitFor(() => expect(seal).toHaveBeenCalled());
  expect(request.mock.calls[0]?.[3]).toMatchObject({
    config: { hosts: [] },
    sharing: { projects: ['project_other'] },
    unrestricted_ack: true,
  });
});

test('model provider keys keep Runbook storage', () => {
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'Add credential' }));
  fireEvent.change(screen.getByLabelText('Credential type'), {
    target: { value: 'model-provider' },
  });
  expect(screen.queryByLabelText('Storage')).toBeNull();
});

test('env_var_vault_credential_warns_self_hosted', async () => {
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'Add credential' }));
  fireEvent.change(screen.getByLabelText('Credential type'), { target: { value: 'api-key' } });
  fireEvent.change(screen.getByLabelText('Storage'), { target: { value: 'anthropic_vault' } });
  expect(screen.getByText(/Doesn’t work in self-hosted sandboxes/)).toBeVisible();
  await expectNoAxeViolations(document.body);
  // An MCP credential works in both sandbox modes.
  fireEvent.change(screen.getByLabelText('Credential type'), {
    target: { value: 'mcp-bearer' },
  });
  fireEvent.change(screen.getByLabelText('Storage'), { target: { value: 'anthropic_vault' } });
  expect(screen.queryByText(/Doesn’t work in self-hosted sandboxes/)).toBeNull();
  cleanup();
  // A written environment-variable credential says so too.
  reads.credentials = [vaultSecret];
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'Rates key' }));
  expect(screen.getByText(/Doesn’t work in self-hosted sandboxes/)).toBeVisible();
});

test('vault_credential_has_no_test_button', async () => {
  reads.credentials = [vaultMcp];
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'CRM bearer' }));
  expect(screen.queryByRole('button', { name: 'Test connection' })).toBeNull();
  const stored = screen.getByRole('group', { name: 'Anthropic vault storage' });
  expect(within(stored).getByText('Stored in Anthropic vault marketing-prod')).toBeVisible();
  expect(within(stored).getByText('vcrd_01Example')).toBeVisible();
  expect(within(stored).getByText('2 tools discovered')).toBeVisible();
  expect(screen.getByLabelText('Rotate token (optional)')).toHaveAttribute('type', 'password');
  expect(screen.getByRole('button', { name: 'Revoke' })).toBeEnabled();
  await expectNoAxeViolations(document.body);

  // Rotation reseals the token; the vault updates the Anthropic credential.
  request.mockResolvedValueOnce(vaultMcp);
  fireEvent.change(screen.getByLabelText('Rotate token (optional)'), {
    target: { value: 'rotated-token' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save credential' }));
  await waitFor(() => expect(seal).toHaveBeenCalled());
  expect(seal.mock.calls[0]![3]).toEqual({ token: 'rotated-token' });
  expect(request.mock.calls[0]![3]).not.toHaveProperty('storage');
  expect(request.mock.calls[0]![3]).toMatchObject({ sharing: { projects: ['project_sample'] } });
});

test('a vault MCP credential whose tools are unknown says how to rediscover them', () => {
  reads.credentials = [{ ...vaultMcp, anthropic_tools_status: 'unknown', anthropic_tools: null }];
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'CRM bearer' }));
  const stored = screen.getByRole('group', { name: 'Anthropic vault storage' });
  expect(within(stored).getByText('Tools unknown')).toBeVisible();
  expect(within(stored).getByText(/Rotate the token to list them again/)).toBeVisible();
});

test('immutable_fields_read_only_after_write', async () => {
  reads.credentials = [vaultMcp, vaultSecret];
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'CRM bearer' }));
  expect(screen.getByLabelText('MCP server URL')).toHaveAttribute('readonly');
  expect(screen.getAllByText(/Revoke and re-create to change/).length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole('button', { name: 'Rates key' }));
  expect(screen.getByLabelText('Hosts')).toHaveAttribute('readonly');
  expect(screen.getByLabelText('Environment variable name')).toHaveAttribute('readonly');
  expect(screen.getByLabelText('Environment variable name')).toHaveValue('RATES_KEY');
  await expectNoAxeViolations(document.body);
  cleanup();
  // Not yet written: the URL can still change.
  reads.credentials = [{ ...vaultMcp, anthropic_credential_id: null }];
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'CRM bearer' }));
  expect(screen.getByLabelText('MCP server URL')).not.toHaveAttribute('readonly');
  expect(screen.getByText('Not written yet')).toBeVisible();
});

test('vault_errors_render_helpfully', async () => {
  reads.credentials = [vaultMcp];
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'CRM bearer' }));
  const save = async (code: string, status: number, expected: RegExp) => {
    request.mockResolvedValueOnce(vaultMcp);
    seal.mockRejectedValueOnce(vaultError(code, status));
    fireEvent.change(screen.getByLabelText('Rotate token (optional)'), {
      target: { value: 'rotated-token' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save credential' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(expected);
  };
  await save('anthropic.vault_full', 409, /holds 20 credentials.*another vault/);
  await save('credential.anthropic_vault_duplicate', 409, /same MCP server URL or secret name/);
  await save(
    'anthropic.vault_outcome_unknown',
    502,
    /Enter the secret again under Rotate and save.*revoke the credential/,
  );
  await save('provider.anthropic_default_workspace', 422, /never the default workspace/);

  // A revoke whose cleanup is pending explains itself and offers a retry.
  mutate.mockRejectedValueOnce(vaultError('credential.anthropic_vault_cleanup_pending'));
  fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm revoke' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/isn’t revoked yet.*Retry revoke/);
  await expectNoAxeViolations(document.body);
  mutate.mockResolvedValueOnce(undefined);
  fireEvent.click(screen.getByRole('button', { name: 'Retry revoke' }));
  await waitFor(() => expect(mutate).toHaveBeenCalledTimes(2));
  expect(mutate.mock.calls[1]![0]).toEqual({
    method: 'POST',
    path: '/credentials/vault_mcp/revoke',
  });
  expect(await screen.findByText('Credential revoked.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Retry revoke' })).toBeNull();
});

test('outcome unknown asks for the secret again, and a save without it says so', async () => {
  reads.credentials = [{ ...vaultMcp, anthropic_credential_id: null }];
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'CRM bearer' }));
  request.mockResolvedValueOnce(vaultMcp);
  seal.mockRejectedValueOnce(vaultError('anthropic.vault_outcome_unknown', 502));
  fireEvent.change(screen.getByLabelText('Rotate token (optional)'), {
    target: { value: 'first-try' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save credential' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    /Enter the secret again under Rotate and save.*Or revoke/,
  );
  // Saving the settings alone sends no secret: it must not read as if it were rewritten.
  request.mockResolvedValueOnce(vaultMcp);
  fireEvent.click(screen.getByRole('button', { name: 'Save credential' }));
  expect(await screen.findByText(/No secret was sent to the Anthropic vault/)).toBeVisible();
  expect(screen.queryByText('Credential saved.')).toBeNull();
  expect(seal).toHaveBeenCalledTimes(2);
  expect(seal.mock.calls[1]![3]).toEqual({});
});

test('a delete whose vault cleanup is pending offers Retry revoke', async () => {
  reads.credentials = [vaultMcp];
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'CRM bearer' }));
  mutate.mockRejectedValueOnce(vaultError('credential.anthropic_vault_cleanup_pending'));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm delete' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/isn’t revoked yet/);
  mutate.mockResolvedValueOnce(undefined);
  fireEvent.click(screen.getByRole('button', { name: 'Retry revoke' }));
  await waitFor(() =>
    expect(mutate).toHaveBeenLastCalledWith({
      method: 'POST',
      path: '/credentials/vault_mcp/revoke',
    }),
  );
});

test('an environment-variable vault credential reaches at most 16 hosts, without ports', async () => {
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'Add credential' }));
  fireEvent.change(screen.getByLabelText('Credential type'), { target: { value: 'secret' } });
  fireEvent.change(screen.getByLabelText('Storage'), { target: { value: 'anthropic_vault' } });
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'project_sample' } });
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Rates key' } });
  fireEvent.change(screen.getByLabelText('Environment variable name'), {
    target: { value: 'RATES_KEY' },
  });
  fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'fixture-value' } });
  const hosts = Array.from({ length: 17 }, (_, i) => `h${i}.example.test`).join(', ');
  fireEvent.change(screen.getByLabelText('Hosts'), { target: { value: hosts } });
  fireEvent.click(screen.getByRole('button', { name: 'Save credential' }));
  expect((await screen.findAllByText(/at most 16 hosts/))[0]).toBeVisible();
  fireEvent.change(screen.getByLabelText('Hosts'), {
    target: { value: 'rates.example.test:8443' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save credential' }));
  expect((await screen.findAllByText(/without a port/))[0]).toBeVisible();
  expect(request).not.toHaveBeenCalled();
});

test('a vault list that fails to load says so', () => {
  reads.vaultsFail = true;
  open(anthropic);
  fireEvent.click(screen.getByRole('button', { name: 'Add credential' }));
  fireEvent.change(screen.getByLabelText('Credential type'), { target: { value: 'mcp-bearer' } });
  fireEvent.change(screen.getByLabelText('Storage'), { target: { value: 'anthropic_vault' } });
  expect(screen.getByRole('alert')).toHaveTextContent(/project’s vaults couldn’t be loaded/);
});
