// @vitest-environment jsdom
// Connect a system under the Anthropic runner with Anthropic vault storage
// (design §6.6), and what a vault-stored connection shows.
import type * as sealModule from './seal';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { createMemoryHistory } from '@tanstack/react-router';
import { http, HttpResponse } from 'msw';
import { App } from '../../App';
import { sessionStore } from '../../api/token-store';
import { createAppRouter } from '../../routes/router';
import { server } from '../../test/msw/server';
import { expectNoAxeViolations } from '../../test/axe';
import * as fixture from '../../../e2e/runner/fixtures';

const { seal } = vi.hoisted(() => ({ seal: vi.fn() }));
vi.mock('./seal', async (original) => ({
  ...(await original<typeof sealModule>()),
  saveCredentialSecrets: seal,
  verifyCredentialReceipt: vi.fn(async () => undefined),
}));

afterEach(() => {
  cleanup();
  sessionStore.clearCookieSession();
  vi.clearAllMocks();
});

const status = {
  ...fixture.fixtureStatus,
  vault_identity_key: 'trusted-key',
  groups: [
    { id: fixture.group, name: 'Primary', kind: 'anthropic', projects: [fixture.project.id] },
  ],
  runners: [
    {
      id: 'runner_anthropic',
      group_id: fixture.group,
      kind: 'anthropic',
      name: 'Claude',
      status: 'ready',
      running: 0,
      capacity: 4,
      version: '0.2.0',
    },
  ],
};
const credential = {
  id: 'cred_vault',
  name: 'GitHub',
  type: 'mcp-bearer',
  status: 'active',
  delivery: [],
  label: 'read',
  groups: [fixture.group],
  sharing: { projects: [fixture.project.id] },
  config: { url: 'https://api.githubcopilot.com/mcp/readonly' },
  secret_meta: { token: { version: 1 } },
  storage: 'anthropic_vault',
  provider_id: 'prov_claude',
  anthropic_vault_name: 'default',
  anthropic_credential_id: 'vcrd_01Example',
  anthropic_tools_status: 'discovered',
  anthropic_tools: [{ name: 'search_issues' }],
};
const connection = {
  id: 'conn_vault',
  name: 'GitHub',
  url: 'https://api.githubcopilot.com/mcp/readonly',
  transport: 'streamable-http',
  credential_id: credential.id,
  storage: 'anthropic_vault',
  sharing: { projects: 'none' },
  pinned_snapshot_id: null,
};

function openAt(path: string, refuseServer = false, extra: Record<string, unknown> = {}) {
  const sent: { method: string; path: string; body: unknown }[] = [];
  sessionStore.setCookieSession();
  server.use(
    http.get('*/v1/me', () => HttpResponse.json(fixture.fixtureMe)),
    http.get('*/v1/orgs', () => HttpResponse.json({ items: [fixture.fixtureMe.org] })),
    http.get('*/v1/orgs/:org/projects', () =>
      HttpResponse.json({ items: [fixture.fixtureProject] }),
    ),
    http.get('*/v1/orgs/:org/users', () => HttpResponse.json({ items: [] })),
    http.get('*/v1/orgs/:org/teams', () => HttpResponse.json({ items: [] })),
    http.get('*/v1/orgs/:org/runner', () => HttpResponse.json(status)),
    http.get('*/v1/runners/:install/proxy/runner/v1/*', ({ request }) => {
      const path = new URL(request.url).pathname.split('/proxy/runner/v1')[1]!;
      const reads: Record<string, unknown> = {
        '/providers': {
          items: [{ id: 'prov_claude', name: 'Claude API', type: 'anthropic-api' }],
        },
        '/anthropic/vaults': { items: [] },
        '/presets': { items: [] },
        '/credentials': { items: [credential] },
        [`/credentials/${credential.id}`]: credential,
        '/mcp-servers': { items: [connection] },
        [`/mcp-servers/${connection.id}`]: connection,
        '/proposals': { items: [] },
        ...extra,
      };
      return reads[path] !== undefined
        ? HttpResponse.json(reads[path])
        : HttpResponse.json({ error: { code: 'fixture.unexpected_read' } }, { status: 404 });
    }),
    http.patch('*/v1/runners/:install/proxy/runner/v1/*', async ({ request }) => {
      const path = new URL(request.url).pathname.split('/proxy/runner/v1')[1]!;
      sent.push({ method: 'PATCH', path, body: await request.json() });
      return HttpResponse.json(connection);
    }),
    http.post('*/v1/runners/:install/proxy/runner/v1/*', async ({ request }) => {
      const path = new URL(request.url).pathname.split('/proxy/runner/v1')[1]!;
      const body = await request.json();
      sent.push({ method: 'POST', path, body });
      if (refuseServer && path === '/mcp-servers')
        return HttpResponse.json(
          { error: { code: 'catalog.anthropic_vault_credential', message: 'terse' } },
          { status: 422 },
        );
      return HttpResponse.json(path === '/credentials' ? credential : connection);
    }),
  );
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />);
  return { sent, router };
}

test('connect_a_system_into_an_anthropic_vault', async () => {
  const { sent, router } = openAt(`/runner/${fixture.group}/connections/new`);
  fireEvent.click(await screen.findByRole('radio', { name: /GitHub/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  const storage = await screen.findByLabelText('Storage');
  fireEvent.change(storage, { target: { value: 'anthropic_vault' } });
  fireEvent.change(await screen.findByLabelText('Project'), {
    target: { value: fixture.project.id },
  });
  fireEvent.change(screen.getByLabelText('Bearer token'), { target: { value: 'fixture-token' } });
  await expectNoAxeViolations(document.body);
  fireEvent.click(screen.getByRole('button', { name: /Confirm and connect/ }));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[0]).toMatchObject({
    path: '/credentials',
    body: {
      type: 'mcp-bearer',
      storage: 'anthropic_vault',
      provider_id: 'prov_claude',
      vault_name: 'default',
      sharing: { projects: [fixture.project.id] },
      groups: [fixture.group],
    },
  });
  expect(seal.mock.calls[0]![3]).toEqual({ token: 'fixture-token' });
  expect(JSON.stringify(sent)).not.toContain('fixture-token');
  expect(sent[1]).toMatchObject({
    path: '/mcp-servers',
    body: { storage: 'anthropic_vault', credential_id: credential.id },
  });
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(
      `/runner/${fixture.group}/connections/${connection.id}`,
    ),
  );
});

test('a vault-stored connection shows its vault and has no Test', async () => {
  openAt(`/runner/${fixture.group}/connections/${connection.id}`);
  const stored = await screen.findByRole('group', { name: 'Anthropic vault storage' });
  expect(within(stored).getByText('Stored in Anthropic vault default')).toBeVisible();
  expect(within(stored).getByText('vcrd_01Example')).toBeVisible();
  expect(within(stored).getByText('1 tool discovered')).toBeVisible();
  expect(screen.queryByRole('button', { name: /Test connection/ })).toBeNull();
  expect(screen.getByRole('button', { name: 'Rotate bearer token' })).toBeVisible();
  await expectNoAxeViolations(document.body);
});

test('sharing a vault connection keeps its credential with its one project', async () => {
  const { sent } = openAt(`/runner/${fixture.group}/connections/${connection.id}?tab=share`);
  expect(await screen.findByText(/stays shared with Operations only/)).toBeVisible();
  expect(screen.queryByRole('checkbox', { name: /Share the linked credential/ })).toBeNull();
  // The connection's sharing starts at the credential's project.
  expect(screen.getByLabelText('Project access')).toHaveValue('selected');
  expect(screen.getByRole('checkbox', { name: 'Operations' })).toBeChecked();
  await expectNoAxeViolations(document.body);
  fireEvent.change(screen.getByLabelText('Project access'), { target: { value: 'all' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save project access' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/Share it with Operations only/);
  expect(sent).toHaveLength(0);
  fireEvent.change(screen.getByLabelText('Project access'), { target: { value: 'selected' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save project access' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual({
    method: 'PATCH',
    path: `/mcp-servers/${connection.id}`,
    body: { sharing: { projects: [fixture.project.id] } },
  });
});

test('a server whose credential is in a linked Console vault needs no Runbook credential', async () => {
  const { sent } = openAt(`/runner/${fixture.group}/connections/new`, true);
  fireEvent.click(await screen.findByRole('radio', { name: /Custom/ }));
  fireEvent.change(screen.getByLabelText('Sign-in method'), { target: { value: 'linked' } });
  fireEvent.change(screen.getByLabelText('MCP server URL'), {
    target: { value: 'https://crm.example.test/mcp' },
  });
  fireEvent.change(screen.getByLabelText('Connection name'), { target: { value: 'CRM' } });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  expect(await screen.findByText(/linked Console vault holds its credential/)).toBeVisible();
  expect(screen.queryByLabelText('Storage')).toBeNull();
  await expectNoAxeViolations(document.body);
  fireEvent.click(screen.getByRole('button', { name: /Confirm and connect/ }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual({
    method: 'POST',
    path: '/mcp-servers',
    body: {
      name: 'CRM',
      url: 'https://crm.example.test/mcp',
      transport: 'streamable-http',
      storage: 'anthropic_vault',
      sharing: { projects: 'none' },
    },
  });
  expect(await screen.findByRole('alert')).toHaveTextContent(/linked Console vault/);
});

test('the Anthropic runner offers a linked-vault sign-in', async () => {
  openAt(`/runner/${fixture.group}/connections/new`);
  const method = await screen.findByLabelText('Sign-in method');
  expect(within(method).getByRole('option', { name: /linked Console vault/ })).toBeVisible();
});

test('tools of a linked-vault server can be entered by hand', async () => {
  // Its credential is in a linked Console vault: when the server needs a sign-in to list its tools, an owner
  // enters them, and they're pinned as entered manually.
  const linked = {
    ...connection,
    id: 'conn_linked',
    name: 'CRM',
    url: 'https://crm.example.test/mcp',
    credential_id: null,
  };
  const { sent } = openAt(`/runner/${fixture.group}/connections/${linked.id}?tab=tools`, false, {
    '/mcp-servers': { items: [linked] },
    [`/mcp-servers/${linked.id}`]: linked,
    [`/mcp-servers/${linked.id}/tools`]: { snapshot: null },
    [`/mcp-servers/${linked.id}/drift`]: {
      latest: null,
      changes: { added: [], changed: [], removed: [] },
    },
  });
  const enter = await screen.findByRole('button', { name: 'Enter tools by hand' });
  await waitFor(() => expect(enter).toBeEnabled());
  expect(screen.getByText(/or enter them by hand if listing them needs a sign-in/)).toBeVisible();
  fireEvent.click(enter);
  const form = screen.getByRole('group', { name: 'Enter tools by hand' });
  expect(form).toHaveTextContent(/needs a sign-in to list its tools/);
  fireEvent.change(within(form).getByLabelText('Tool 1 name'), {
    target: { value: 'search_records' },
  });
  fireEvent.change(within(form).getByLabelText('Tool 1 description (optional)'), {
    target: { value: 'Search CRM records' },
  });
  fireEvent.change(within(form).getByLabelText('Tool 1 classification'), {
    target: { value: 'read' },
  });
  fireEvent.click(within(form).getByRole('button', { name: 'Add tool' }));
  // A second tool with the same name is refused before anything is sent.
  fireEvent.change(within(form).getByLabelText('Tool 2 name'), {
    target: { value: 'search_records' },
  });
  fireEvent.click(within(form).getByRole('button', { name: 'Save tools' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/unique name/);
  expect(sent).toHaveLength(0);
  fireEvent.change(within(form).getByLabelText('Tool 2 name'), {
    target: { value: 'update_record' },
  });
  // A new tool starts destructive, as discovered tools do.
  expect(within(form).getByLabelText('Tool 2 classification')).toHaveValue('destructive');
  await expectNoAxeViolations(document.body);
  fireEvent.click(within(form).getByRole('button', { name: 'Save tools' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual({
    method: 'POST',
    path: `/mcp-servers/${linked.id}/pin`,
    body: {
      manual_tools: [
        { name: 'search_records', description: 'Search CRM records', label: 'read' },
        { name: 'update_record', label: 'destructive' },
      ],
      never_allowed: [],
    },
  });
  // As after a first discovered pin, sharing comes next.
  expect(await screen.findByRole('heading', { name: 'Share with projects' })).toBeVisible();
});

test('pinned tools entered by hand say so', async () => {
  const linked = {
    ...connection,
    id: 'conn_linked',
    credential_id: null,
    pinned_snapshot_id: 'snap',
  };
  openAt(`/runner/${fixture.group}/connections/${linked.id}?tab=tools`, false, {
    '/mcp-servers': { items: [linked] },
    [`/mcp-servers/${linked.id}`]: linked,
    [`/mcp-servers/${linked.id}/tools`]: {
      snapshot: {
        snapshot_id: 'snap',
        hash: 'h',
        manual: true,
        tools: [{ name: 'search_records', inputSchema: { type: 'object' } }],
      },
    },
    [`/mcp-servers/${linked.id}/drift`]: {
      latest: null,
      changes: { added: [], changed: [], removed: [] },
    },
  });
  expect(await screen.findByText(/Entered by hand/)).toBeVisible();
  // A vault server with a Runbook-known credential has no manual entry: its tools come from its credential.
  cleanup();
  openAt(`/runner/${fixture.group}/connections/${connection.id}?tab=tools`, false, {
    [`/mcp-servers/${connection.id}/tools`]: { snapshot: null },
    [`/mcp-servers/${connection.id}/drift`]: {
      latest: null,
      changes: { added: [], changed: [], removed: [] },
    },
  });
  expect(await screen.findByRole('button', { name: 'Discover tools' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Enter tools by hand' })).toBeNull();
});

test('the linked-vault sign-in says how its tools are listed', async () => {
  openAt(`/runner/${fixture.group}/connections/new`);
  fireEvent.click(await screen.findByRole('radio', { name: /Custom/ }));
  fireEvent.change(screen.getByLabelText('Sign-in method'), { target: { value: 'linked' } });
  fireEvent.change(screen.getByLabelText('MCP server URL'), {
    target: { value: 'https://crm.example.test/mcp' },
  });
  fireEvent.change(screen.getByLabelText('Connection name'), { target: { value: 'CRM' } });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  expect(
    await screen.findByText(/lists its tools without signing in.*enter them by hand under Tools/),
  ).toBeVisible();
});
