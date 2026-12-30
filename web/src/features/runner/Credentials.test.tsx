// @vitest-environment jsdom
import type * as sealModule from './seal';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { Credentials, type Credential } from './Credentials';
import { readSource, formDestination } from './credentialForm';
import { CREDENTIAL_TYPES } from '../../../../runner/packages/shared/src/credential-manifest';
import { destinationBinding } from './destination-binding';

const { request, identity, seal } = vi.hoisted(() => ({
  request: vi.fn(),
  identity: vi.fn(async () => 'trusted-key'),
  seal: vi.fn(),
}));
const row = {
  id: 'opened',
  name: 'First credential',
  type: 'mcp-bearer',
  status: 'active',
  delivery: ['mcp'],
  label: 'destructive',
  groups: 'all',
  sharing: { projects: 'none' as const },
  config: { url: 'https://mcp.example' },
  secret_meta: {},
};
let listed: Credential = row;
vi.mock('./api', () => ({
  useRunnerQuery: (_status: unknown, path: string) => ({
    data: {
      items: path.includes('presets')
        ? [
            {
              type: 'mcp-bearer',
              title: 'Remote preset',
              test: '',
              configFields: [{ name: 'token', label: 'Fake metadata', kind: 'text' }],
              secretFields: [{ name: 'token', label: 'Token' }],
            },
          ]
        : [listed],
    },
  }),
  useRunnerMutation: () => ({ isPending: false }),
  runnerRequest: request,
  runnerVaultIdentity: identity,
  runnerError: (error: Error) => error.message,
  runnerErrorCode: (error: { body?: { error?: { code?: string } } }) => error?.body?.error?.code,
}));
vi.mock('./seal', async (original) => ({
  ...(await original<typeof sealModule>()),
  saveCredentialSecrets: seal,
}));

afterEach(() => {
  cleanup();
  listed = row;
  identity.mockReset().mockResolvedValue('trusted-key');
  request.mockReset();
  vi.clearAllMocks();
});

function open(existing = true) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Credentials
        status={{
          status: 'online',
          install_id: 'install',
          groups: [
            {
              id: 'rg_native',
              kind: 'native',
              name: 'Native',
              all_projects: true,
              projects: [],
            },
          ],
          runners: [],
        }}
        org="org"
        editable
        projects={[{ id: 'prj_chat', title: 'Chat', slug: 'chat' }]}
      />
    </QueryClientProvider>,
  );
  if (existing) fireEvent.click(screen.getByRole('button', { name: listed.name }));
}

it('classifies credential fields using the browser manifest', () => {
  open();
  expect(screen.queryByLabelText('Fake metadata')).toBeNull();
  expect(screen.getByLabelText('MCP server URL')).toHaveValue('https://mcp.example');
  expect(screen.getByLabelText('Replace token (optional)')).toHaveAttribute('type', 'password');
});

it('confirms a pending Secret Manager reference with its original request policy', async () => {
  const request_policy = {
    version: 1,
    max_requests: 2,
    routes: [
      {
        id: 'post_message',
        method: 'POST',
        path: '/api/chat.postMessage',
        effect: 'write',
        parameters: { channel: { type: 'string', max_length: 32 } },
        body: { channel: { $parameter: 'channel' } },
      },
    ],
  };
  const secret_source = {
    type: 'gcp-secret-manager',
    resource: 'projects/example-prod/secrets/slack-bot-token',
    version: 'latest',
  };
  listed = {
    ...row,
    type: 'api-key',
    status: 'needs_secret',
    delivery: ['proxy'],
    groups: ['rg_native'],
    sharing: { projects: ['prj_chat'] },
    label: 'write',
    config: {
      hosts: ['slack.com'],
      header_name: 'authorization',
      header_format: 'Bearer {}',
      request_policy,
      secret_source,
    },
  };
  request.mockResolvedValueOnce(listed);
  open();
  fireEvent.click(screen.getByRole('button', { name: 'Save credential' }));
  expect(await screen.findByText('Credential saved.')).toBeVisible();
  expect(request).toHaveBeenCalledWith('install', '/credentials/opened', 'PATCH', {
    name: listed.name,
    type: 'api-key',
    groups: ['rg_native'],
    sharing: listed.sharing,
    config: { ...listed.config, test: { method: 'GET', path: '/' } },
  });
  expect(seal).toHaveBeenCalledWith(
    expect.any(Function),
    'org',
    expect.objectContaining({ config: expect.objectContaining({ request_policy }) }),
    { key: JSON.stringify(secret_source, ['resource', 'type', 'version']) },
    { installId: 'install', identityKey: 'trusted-key' },
  );
  expect(screen.getByText('HTTPS request policy (read-only)')).toBeVisible();
  expect(screen.getByText('POST /api/chat.postMessage')).toBeVisible();
});

it('refuses to send a secret to a different credential ID returned from a rotation update', async () => {
  open();
  request.mockResolvedValueOnce({ ...row, id: 'sibling' });
  fireEvent.change(screen.getByLabelText('Replace token (optional)'), {
    target: { value: 'replacement' },
  });
  fireEvent.submit(screen.getByRole('button', { name: 'Save credential' }).closest('form')!);
  expect(await screen.findByRole('alert')).toHaveTextContent(/credential.*changed/i);
  expect(request).toHaveBeenCalledWith(
    'install',
    '/credentials/opened',
    'PATCH',
    expect.anything(),
  );
  expect(request.mock.calls[0]?.[3]).not.toHaveProperty('label');
  expect(JSON.stringify(request.mock.calls)).not.toContain('replacement');
  expect(seal).not.toHaveBeenCalled();
});

it('requires a vault receipt before sealing to the ID from a create reply', async () => {
  open(false);
  request.mockResolvedValueOnce(row);
  fireEvent.click(screen.getByRole('button', { name: 'Add credential' }));
  fireEvent.change(screen.getByLabelText('Credential type'), { target: { value: 'mcp-bearer' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
    target: { value: 'New credential' },
  });
  fireEvent.change(screen.getByLabelText('MCP server URL'), {
    target: { value: 'https://mcp.example' },
  });
  fireEvent.change(screen.getByLabelText(/token/i, { selector: 'input[type="password"]' }), {
    target: { value: 'new-secret' },
  });
  fireEvent.submit(screen.getByRole('button', { name: 'Save credential' }).closest('form')!);
  expect(await screen.findByRole('alert')).toHaveTextContent(/vault credential receipt/i);
  expect(seal).not.toHaveBeenCalled();
});

it('flags an OAuth issuer on a different host before confirmation', async () => {
  const { OAuthCredentialActions } = await import('./OAuthCredentialActions');
  request.mockResolvedValueOnce({
    confirmed: false,
    groups: 'all',
    config: { url: 'https://resources.example/mcp', issuer: 'https://issuer.example' },
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OAuthCredentialActions
        credential={{
          ...row,
          type: 'mcp-oauth',
          groups: 'all',
          config: { url: 'https://resources.example/mcp' },
        }}
        install="install"
        org="org"
        disabled={false}
        notify={vi.fn()}
        errors={vi.fn()}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Discover OAuth endpoints' }));
  expect(
    await screen.findByText(/Check this sign-in domain with your workspace administrator/),
  ).toBeVisible();
  expect(screen.getByRole('button', { name: 'Confirm endpoints' })).toBeEnabled();
});

const oauthRow = {
  ...row,
  type: 'mcp-oauth',
  config: {
    url: 'https://mcp.example',
    issuer: 'https://auth.example',
    resource: 'https://mcp.example',
    registration_mode: 'pre-registered',
    client_id: 'client',
    token_endpoint_auth_method: 'none',
    iss_supported: false,
    authorization_endpoint: 'https://auth.example/authorize',
    token_endpoint: 'https://auth.example/token',
    redirect_uri: 'https://runbook.example/v1/runner/oauth/callback/opened',
  },
};

async function signFixture(fields: string[]) {
  const { lengthPrefixed, toBase64Url } = await import('./encoding');
  const key = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  identity.mockResolvedValueOnce(
    toBase64Url(new Uint8Array(await crypto.subtle.exportKey('raw', key.publicKey))),
  );
  return toBase64Url(
    new Uint8Array(
      await crypto.subtle.sign('Ed25519', key.privateKey, new Uint8Array(lengthPrefixed(fields))),
    ),
  );
}

it.each([false, true])(
  'verifies the vault account display before enabling confirmation (changed content: %s)',
  async (tampered) => {
    const { OAuthCredentialActions } = await import('./OAuthCredentialActions');
    const { credentialBindingHash } = await import('./destination-binding');
    const binding = await credentialBindingHash(oauthRow);
    const expires = Date.now() + 60_000;
    const operation = 'A'.repeat(43);
    const signature = await signFixture([
      'runbook-runner/oauth-account/v1',
      'org',
      'install',
      row.id,
      binding,
      operation,
      '',
      'false',
      String(expires),
    ]);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <OAuthCredentialActions
          credential={{
            ...oauthRow,
            oauth_status: {
              account_confirmation: operation,
              account_confirmation_signature: signature,
              account_confirmation_expires_at_ms: expires,
              account_changed: false,
              pending_account: tampered ? 'Unverified label' : null,
            },
          }}
          install="install"
          org="org"
          disabled={false}
          notify={vi.fn()}
          errors={vi.fn()}
        />
      </QueryClientProvider>,
    );
    if (tampered) {
      expect(
        await screen.findByText('Could not verify the vault account confirmation.'),
      ).toBeVisible();
      expect(screen.queryByText(/Unverified label/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Confirm account and connect' })).toBeNull();
    } else {
      expect(await screen.findByText(/Account not reported by the provider/)).toBeVisible();
      expect(request).not.toHaveBeenCalled();
      request.mockResolvedValueOnce({ connected: true });
      fireEvent.click(screen.getByRole('button', { name: 'Confirm without a reported account' }));
      await waitFor(() =>
        expect(request).toHaveBeenCalledWith(
          'install',
          '/credentials/opened/oauth-confirm',
          'POST',
          { binding_hash: binding, confirm_account: operation },
        ),
      );
    }
  },
);

it.each([false, true])(
  'verifies the vault signature on an OAuth start (changed signature: %s)',
  async (tampered) => {
    const { OAuthCredentialActions } = await import('./OAuthCredentialActions');
    const { credentialBindingHash, destinationBinding } = await import('./destination-binding');
    const { oauthAuthorizationUrl } =
      await import('../../../../runner/packages/shared/src/oauth-binding');
    const binding = await credentialBindingHash(oauthRow);
    const authorization = oauthAuthorizationUrl(
      destinationBinding(oauthRow),
      'b'.repeat(43),
      'c'.repeat(43),
    );
    const expires = Date.now() + 60_000;
    const handoff = 'd'.repeat(43);
    const signature = await signFixture([
      'runbook-runner/oauth-start/v1',
      'org',
      'install',
      row.id,
      binding,
      authorization,
      'nonce',
      'session',
      'request',
      String(expires),
      tampered ? 'e'.repeat(43) : handoff,
    ]);
    request.mockResolvedValueOnce({
      authorization_url: authorization,
      identity_signature: signature,
      expires_at_ms: expires,
      nonce_hash: 'nonce',
      session_hash: 'session',
      request_id: 'request',
    });
    const errors = vi.fn();
    const notify = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <OAuthCredentialActions
          credential={oauthRow}
          handoff={{ id: row.id, authorizationHandoff: handoff }}
          install="install"
          org="org"
          disabled={false}
          notify={notify}
          errors={errors}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    if (tampered) {
      await waitFor(() =>
        expect(errors).toHaveBeenCalledWith('Could not verify the vault authorization.'),
      );
    } else {
      await waitFor(() =>
        expect(notify).toHaveBeenCalledWith(
          'Open the authorization URL printed by the CLI in this browser.',
        ),
      );
    }
  },
);

it.each([false, true])(
  'a vault reconnect that registers the client again verifies its new client ID (mismatch: %s)',
  async (mismatch) => {
    // Design §6.6: the vault registers a dynamic client again; only its client ID changes.
    const { OAuthCredentialActions } = await import('./OAuthCredentialActions');
    const { credentialBindingHash, destinationBinding } = await import('./destination-binding');
    const { oauthAuthorizationUrl } =
      await import('../../../../runner/packages/shared/src/oauth-binding');
    const vaulted = {
      ...oauthRow,
      config: { ...oauthRow.config, registration_mode: 'dynamic' },
      storage: 'anthropic_vault' as const,
    };
    const next = { ...vaulted, config: { ...vaulted.config, client_id: 'client-2' } };
    const binding = await credentialBindingHash(next);
    const authorization = oauthAuthorizationUrl(
      destinationBinding(next),
      'b'.repeat(43),
      'c'.repeat(43),
    );
    const expires = Date.now() + 60_000;
    const handoff = 'd'.repeat(43);
    const signature = await signFixture([
      'runbook-runner/oauth-start/v1',
      'org',
      'install',
      row.id,
      binding,
      authorization,
      'nonce',
      'session',
      'request',
      String(expires),
      handoff,
    ]);
    request.mockResolvedValueOnce({
      authorization_url: authorization,
      identity_signature: signature,
      expires_at_ms: expires,
      nonce_hash: 'nonce',
      session_hash: 'session',
      request_id: 'request',
      binding_hash: mismatch ? (await credentialBindingHash(vaulted)) + 'x' : binding,
    });
    const errors = vi.fn();
    const notify = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <OAuthCredentialActions
          credential={vaulted}
          handoff={{ id: row.id, authorizationHandoff: handoff }}
          install="install"
          org="org"
          disabled={false}
          notify={notify}
          errors={errors}
        />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    if (mismatch) {
      await waitFor(() =>
        expect(errors).toHaveBeenCalledWith('Could not verify the vault authorization.'),
      );
    } else {
      await waitFor(() =>
        expect(notify).toHaveBeenCalledWith(
          'Open the authorization URL printed by the CLI in this browser.',
        ),
      );
    }
  },
);

it('refuses a changed binding on a reconnect that isn’t a vault-stored dynamic client', async () => {
  const { OAuthCredentialActions } = await import('./OAuthCredentialActions');
  const { credentialBindingHash, destinationBinding } = await import('./destination-binding');
  const { oauthAuthorizationUrl } =
    await import('../../../../runner/packages/shared/src/oauth-binding');
  // Runbook storage: a vault never re-registers it, so a new binding can't be accepted.
  const plain = { ...oauthRow, config: { ...oauthRow.config, registration_mode: 'dynamic' } };
  const next = { ...plain, config: { ...plain.config, client_id: 'client-2' } };
  const binding = await credentialBindingHash(next);
  const authorization = oauthAuthorizationUrl(
    destinationBinding(next),
    'b'.repeat(43),
    'c'.repeat(43),
  );
  const expires = Date.now() + 60_000;
  const handoff = 'd'.repeat(43);
  const signature = await signFixture([
    'runbook-runner/oauth-start/v1',
    'org',
    'install',
    row.id,
    binding,
    authorization,
    'nonce',
    'session',
    'request',
    String(expires),
    handoff,
  ]);
  request.mockResolvedValueOnce({
    authorization_url: authorization,
    identity_signature: signature,
    expires_at_ms: expires,
    nonce_hash: 'nonce',
    session_hash: 'session',
    request_id: 'request',
    binding_hash: binding,
  });
  const errors = vi.fn();
  const notify = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OAuthCredentialActions
        credential={plain}
        handoff={{ id: row.id, authorizationHandoff: handoff }}
        install="install"
        org="org"
        disabled={false}
        notify={notify}
        errors={errors}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
  await waitFor(() =>
    expect(errors).toHaveBeenCalledWith('Could not verify the vault authorization.'),
  );
  expect(notify).not.toHaveBeenCalledWith(
    'Open the authorization URL printed by the CLI in this browser.',
  );
});

it('an OAuth operation whose vault cleanup is pending offers Retry revoke', async () => {
  const { OAuthCredentialActions } = await import('./OAuthCredentialActions');
  const { ApiError } = await import('../../api/client');
  const code = 'credential.anthropic_vault_cleanup_pending';
  request.mockRejectedValueOnce(
    new ApiError({ status: 409, code, body: { error: { code, message: 'terse' } } }),
  );
  const errors = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OAuthCredentialActions
        credential={{ ...oauthRow, storage: 'anthropic_vault' }}
        install="install"
        org="org"
        disabled={false}
        notify={vi.fn()}
        errors={errors}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
  await waitFor(() => expect(errors).toHaveBeenCalledWith(code));
  request.mockResolvedValueOnce(undefined);
  fireEvent.click(await screen.findByRole('button', { name: 'Retry revoke' }));
  await waitFor(() =>
    expect(request).toHaveBeenLastCalledWith('install', '/credentials/opened/revoke', 'POST', {}),
  );
});

it('disconnecting a vault-stored OAuth connection archives its tokens at Anthropic', async () => {
  const { OAuthCredentialActions } = await import('./OAuthCredentialActions');
  const { ApiError } = await import('../../api/client');
  const code = 'credential.anthropic_vault_cleanup_pending';
  const errors = vi.fn();
  const notify = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OAuthCredentialActions
        credential={{ ...oauthRow, storage: 'anthropic_vault' }}
        install="install"
        org="org"
        disabled={false}
        notify={notify}
        errors={errors}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
  expect(screen.getByRole('group', { name: 'Disconnect impact' })).toHaveTextContent(
    /archives the connection in its Anthropic vault, which deletes its tokens/,
  );
  // A write that may have left a copy: the disconnect is refused until that copy is cleared.
  request.mockRejectedValueOnce(
    new ApiError({ status: 409, code, body: { error: { code, message: 'terse' } } }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Confirm disconnect' }));
  await waitFor(() =>
    expect(errors).toHaveBeenCalledWith(
      'A copy of the tokens may still be in the Anthropic vault, so the connection isn’t disconnected yet. Choose Retry disconnect: it clears that copy once Anthropic answers.',
    ),
  );
  expect(screen.queryByRole('button', { name: 'Retry revoke' })).toBeNull();
  request.mockResolvedValueOnce({
    revoked: false,
    pending_purge: false,
    access_token_remaining_ms: 0,
    anthropic_archived: true,
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Retry disconnect' }));
  await waitFor(() =>
    expect(request).toHaveBeenLastCalledWith(
      'install',
      '/credentials/opened/disconnect',
      'POST',
      {},
    ),
  );
  await waitFor(() =>
    expect(notify).toHaveBeenLastCalledWith(
      'Disconnected. Anthropic deleted the tokens from its vault.',
    ),
  );
  expect(screen.queryByRole('button', { name: 'Retry disconnect' })).toBeNull();
});

it('validates and seals a Secret Manager reference against its resource and version', async () => {
  open();
  const source = {
    type: 'gcp-secret-manager',
    resource: 'projects/sample/secrets/mcp',
    version: 'latest',
  };
  fireEvent.change(screen.getByLabelText('Secret source'), { target: { value: source.type } });
  fireEvent.change(screen.getByLabelText('Secret resource name'), {
    target: { value: source.resource },
  });
  fireEvent.change(screen.getByLabelText('Secret version'), { target: { value: '0' } });
  const form = screen.getByRole('button', { name: 'Save credential' }).closest('form')!;
  fireEvent.submit(form);
  expect(await screen.findByRole('alert')).toHaveTextContent(/Secret version.*positive/);
  expect(request).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Secret version'), { target: { value: source.version } });
  request.mockResolvedValueOnce({ ...row, config: { ...row.config, secret_source: source } });
  fireEvent.submit(form);
  await waitFor(() =>
    expect(seal).toHaveBeenCalledWith(
      expect.any(Function),
      'org',
      expect.objectContaining({ config: { ...row.config, secret_source: source } }),
      {
        token:
          '{"resource":"projects/sample/secrets/mcp","type":"gcp-secret-manager","version":"latest"}',
      },
      { installId: 'install', identityKey: 'trusted-key' },
    ),
  );
  expect(
    destinationBinding({ ...row, config: { ...row.config, secret_source: source } }),
  ).toHaveProperty('secret_source', source);
});

it('names the rule when a dynamic client tries to set manual authentication', () => {
  const fields = new FormData();
  fields.set('url', 'https://mcp.example/mcp');
  fields.set('registration_mode', 'dynamic');
  fields.set('token_endpoint_auth_method', 'none');
  expect(() => formDestination(fields, CREDENTIAL_TYPES['mcp-oauth'])).toThrow(
    /client authentication are decided by registration/i,
  );
  fields.set('secret-resource', 'not-a-resource');
  expect(() => readSource(fields)).toThrow(/Secret resource name must use projects/);
});

it('builds a secret destination from its hosts and a test path with one {}', () => {
  const fields = new FormData();
  fields.set('hosts', 'DB.example, api.example');
  fields.set('test-method', 'GET');
  fields.set('test-path', '/v1/check?token={}');
  const destination = formDestination(fields, CREDENTIAL_TYPES.secret);
  expect(destination.config).toEqual({
    hosts: ['DB.example', 'api.example'],
    test: { method: 'GET', path: '/v1/check?token={}' },
  });
  expect(destinationBinding({ ...destination, groups: 'all' })).toEqual({
    hosts: ['api.example', 'db.example'],
    test: { method: 'GET', path: '/v1/check?token={}' },
    groups: 'all',
  });
  fields.set('test-path', '/{}/{}');
  expect(() => formDestination(fields, CREDENTIAL_TYPES.secret)).toThrow(/at most once/);
});

it('renders optional hosts and a multiline secret field', () => {
  open(false);
  fireEvent.click(screen.getByRole('button', { name: 'Add credential' }));
  fireEvent.change(screen.getByLabelText('Credential type'), { target: { value: 'secret' } });
  const hosts = screen.getByLabelText('Hosts');
  const value = screen.getByLabelText('Value');
  expect(hosts).not.toBeRequired();
  expect(value.tagName).toBe('TEXTAREA');
  fireEvent.change(value, { target: { value: 'first line\nsecond line\n' } });
  const form = screen.getByRole('button', { name: 'Save credential' }).closest('form')!;
  expect(new FormData(form).get('secret:value')).toBe('first line\nsecond line\n');
  expect(formDestination(new FormData(form), CREDENTIAL_TYPES.secret).config.hosts).toEqual([]);
  fireEvent.change(hosts, { target: { value: 'api.example.com' } });
  expect(formDestination(new FormData(form), CREDENTIAL_TYPES.secret).config.hosts).toEqual([
    'api.example.com',
  ]);
});

const openAws = () => {
  open(false);
  fireEvent.click(screen.getByRole('button', { name: 'Add credential' }));
  fireEvent.change(screen.getByLabelText('Credential type'), { target: { value: 'aws-keys' } });
  fireEvent.change(screen.getByLabelText('Name', { selector: '[name=name]' }), {
    target: { value: 'aws' },
  });
  fireEvent.change(screen.getByLabelText('Regions'), { target: { value: 'us-east-1' } });
};
const awsKeys = {
  access_key_id: 'AKIAIOSFODNN7EXAMPLE',
  secret_access_key: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
};

it('picks AWS services from a searchable list and binds their exact hosts', () => {
  openAws();
  expect(screen.getByLabelText('CloudWatch Logs')).toBeChecked();
  expect(screen.getByLabelText('IAM')).not.toBeChecked();
  fireEvent.change(screen.getByLabelText('Search AWS services'), { target: { value: 'iam' } });
  expect(screen.getByLabelText('CloudWatch Logs')).not.toBeVisible();
  fireEvent.click(screen.getByLabelText('IAM'));
  const form = screen.getByRole('button', { name: 'Save credential' }).closest('form')!;
  const destination = formDestination(new FormData(form), CREDENTIAL_TYPES['aws-keys']);
  // Services the search hides keep their choice.
  expect(destination.config.services).toEqual(expect.arrayContaining(['iam', 'logs', 'ec2']));
  expect(destinationBinding(destination).hosts).toEqual(
    expect.arrayContaining(['iam.amazonaws.com', 'logs.us-east-1.amazonaws.com']),
  );
  expect(screen.getByLabelText('Bound destination')).toHaveTextContent('iam.amazonaws.com');
  fireEvent.change(screen.getByLabelText('Regions'), {
    target: { value: 'us-east-1, cn-north-1' },
  });
  expect(() => formDestination(new FormData(form), CREDENTIAL_TYPES['aws-keys'])).toThrow(
    /standard AWS region names/,
  );
});

it('seals both AWS key halves as one value and never sends them to the runner', async () => {
  openAws();
  request.mockRejectedValueOnce(new Error('stopped after create'));
  const secret = screen.getByLabelText('Secret access key');
  expect(secret).toHaveAttribute('type', 'password');
  fireEvent.change(screen.getByLabelText('Access key ID'), {
    target: { value: 'ASIAIOSFODNN7EXAMPLE' },
  });
  fireEvent.change(secret, { target: { value: awsKeys.secret_access_key } });
  fireEvent.click(screen.getByRole('button', { name: 'Save credential' }));
  expect(await screen.findByText(/Temporary keys \(ASIA...\) are not supported/)).toBeVisible();
  expect(request).not.toHaveBeenCalled();
});

it('replaces saved AWS keys only as a pair', async () => {
  listed = {
    ...row,
    type: 'aws-keys',
    delivery: ['proxy'],
    config: { regions: ['us-east-1'], services: ['logs'] },
  };
  request.mockResolvedValue(listed);
  open();
  expect(screen.getByLabelText('EC2 and VPC')).not.toBeChecked();
  const id = screen.getByLabelText('Replace access key id (optional)');
  const secret = screen.getByLabelText('Replace secret access key (optional)');
  fireEvent.change(id, { target: { value: awsKeys.access_key_id } });
  fireEvent.click(screen.getByRole('button', { name: 'Save credential' }));
  expect(await screen.findByText('Secret access key is required.')).toBeVisible();
  expect(request).not.toHaveBeenCalled();
  fireEvent.change(id, { target: { value: awsKeys.access_key_id } });
  fireEvent.change(secret, { target: { value: awsKeys.secret_access_key } });
  fireEvent.click(screen.getByRole('button', { name: 'Save credential' }));
  await waitFor(() => expect(seal).toHaveBeenCalled());
  expect(seal.mock.calls[0]![3]).toEqual({ keys: JSON.stringify(awsKeys) });
  expect(JSON.stringify(request.mock.calls)).not.toContain(awsKeys.secret_access_key);
  await waitFor(() => expect(secret).toHaveValue(''));
  expect(id).toHaveValue('');
});
