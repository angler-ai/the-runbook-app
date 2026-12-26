// @vitest-environment jsdom
// Settings › Runner › Anthropic › Vaults (design §6.6): each project's named
// vaults and the Claude Console vaults an org owner links and shares.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { createMemoryHistory } from '@tanstack/react-router';
import { http, HttpResponse } from 'msw';
import { App } from '../../App';
import { sessionStore } from '../../api/token-store';
import { createAppRouter } from '../../routes/router';
import { server } from '../../test/msw/server';
import { expectNoAxeViolations } from '../../test/axe';
import * as fixture from '../../../e2e/runner/fixtures';

afterEach(() => {
  cleanup();
  sessionStore.clearCookieSession();
});

const second = { id: 'project_second', slug: 'marketing', title: 'Marketing' };
const claude = {
  id: 'prov_claude',
  name: 'Claude API',
  type: 'anthropic-api',
  auth: 'stored',
  workspace_id: 'wrkspc_test',
  endpoint: 'https://api.anthropic.com',
  models: [],
  sharing: { projects: 'all' },
};
const anthropicStatus = {
  ...fixture.fixtureStatus,
  groups: [
    {
      id: fixture.group,
      name: 'Primary',
      kind: 'anthropic',
      projects: [fixture.project.id, second.id],
    },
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
const vaults = [
  {
    id: 'vlt_default',
    name: 'default',
    display_name: `runbook-${fixture.project.id}-default`,
    kind: 'owned',
    linked: true,
    project_id: fixture.project.id,
    projects: [],
    credential_count: 3,
    credentials: [],
    keys: [],
  },
  {
    id: 'vlt_marketing',
    name: 'marketing-prod',
    display_name: `runbook-${fixture.project.id}-marketing-prod`,
    kind: 'owned',
    linked: true,
    project_id: fixture.project.id,
    projects: [],
    credential_count: 20,
    credentials: [],
    keys: [],
  },
  {
    id: 'vlt_spare',
    name: 'spare',
    display_name: `runbook-${fixture.project.id}-spare`,
    kind: 'owned',
    linked: true,
    project_id: fixture.project.id,
    projects: [],
    credential_count: 0,
    credentials: [],
    keys: [],
  },
  {
    id: 'vlt_crm',
    name: 'shared-crm',
    display_name: 'CRM tools',
    kind: 'linked',
    linked: true,
    project_id: null,
    projects: [fixture.project.id],
    credential_count: 1,
    credentials: [
      {
        id: 'vcrd_1',
        display_name: 'CRM MCP',
        type: 'static_bearer',
        mcp_server_url: 'https://crm.example.test/mcp',
      },
    ],
    keys: [{ type: 'mcp_server_url', value: 'https://crm.example.test/mcp' }],
  },
  {
    id: 'vlt_console',
    name: null,
    display_name: 'Finance tools',
    kind: 'linkable',
    linked: false,
    project_id: null,
    projects: [],
    credential_count: 2,
    credentials: [
      {
        id: 'vcrd_2',
        display_name: 'Ledger MCP',
        type: 'mcp_oauth',
        mcp_server_url: 'https://ledger.example.test/mcp',
      },
      {
        id: 'vcrd_3',
        display_name: 'Rates key',
        type: 'environment_variable',
        secret_name: 'RATES_KEY',
      },
    ],
    keys: [],
  },
];

type Sent = { method: string; path: string; body: unknown };

function openVaults(role = 'owner', items: unknown[] = vaults) {
  const sent: Sent[] = [];
  sessionStore.setCookieSession();
  server.use(
    http.get('*/v1/me', () =>
      HttpResponse.json({ ...fixture.fixtureMe, org: { ...fixture.fixtureMe.org, role } }),
    ),
    http.get('*/v1/orgs', () => HttpResponse.json({ items: [fixture.fixtureMe.org] })),
    http.get('*/v1/orgs/:org/projects', () =>
      HttpResponse.json({
        items: [fixture.fixtureProject, { ...second, org_id: fixture.fixtureProject.org_id }],
      }),
    ),
    http.get('*/v1/orgs/:org/users', () => HttpResponse.json({ items: [] })),
    http.get('*/v1/orgs/:org/teams', () => HttpResponse.json({ items: [] })),
    http.get('*/v1/orgs/:org/runner', () => HttpResponse.json(anthropicStatus)),
    http.get('*/v1/runners/:install/proxy/runner/v1/*', ({ request }) => {
      const url = new URL(request.url);
      const path = url.pathname.split('/proxy/runner/v1')[1]!;
      if (path === '/providers') return HttpResponse.json({ items: [claude] });
      if (path === '/anthropic/vaults' && url.searchParams.get('provider_id') === claude.id)
        return HttpResponse.json({ items });
      if (path === '/proposals') return HttpResponse.json({ items: [] });
      return HttpResponse.json(
        { error: { code: 'fixture.unexpected_read', message: 'Unknown test resource' } },
        { status: 404 },
      );
    }),
    http.all('*/v1/runners/:install/proxy/runner/v1/anthropic/*', async ({ request }) => {
      const path = new URL(request.url).pathname.split('/proxy/runner/v1')[1]!;
      const text = await request.text();
      sent.push({ method: request.method, path, body: text ? JSON.parse(text) : undefined });
      return request.method === 'DELETE' || request.method === 'PATCH'
        ? new HttpResponse(null, { status: 204 })
        : HttpResponse.json({}, { status: 201 });
    }),
  );
  const router = createAppRouter(
    createMemoryHistory({ initialEntries: [`/runner/${fixture.group}/vaults`] }),
  );
  render(<App router={router} />);
  return sent;
}

test('vaults_page_lists_owned_and_linked', async () => {
  openVaults();
  const owned = await screen.findByRole('table', { name: 'Operations vaults' });
  const rows = within(owned).getAllByRole('row');
  expect(rows.map((row) => row.textContent)).toEqual(
    expect.arrayContaining([
      expect.stringContaining('default'),
      expect.stringContaining('3 of 20'),
      expect.stringContaining('20 of 20'),
    ]),
  );
  expect(within(owned).getByText('marketing-prod')).toBeVisible();
  expect(within(owned).getByText('Full')).toBeVisible();
  // A project with no vault yet still has `default`, made on first use.
  const marketing = screen.getByRole('table', { name: 'Marketing vaults' });
  for (const table of [owned, marketing]) {
    expect(table).toHaveClass('table-fixed');
    expect(within(table).getByRole('columnheader', { name: 'Actions' })).toHaveClass('text-right');
  }
  expect(within(marketing).getByText('default')).toBeVisible();
  expect(within(marketing).getByText(/Created on first use/)).toBeVisible();

  const linked = screen.getByRole('table', { name: 'Linked Console vaults' });
  expect(within(linked).getByText('shared-crm')).toBeVisible();
  expect(within(linked).getByText('CRM tools')).toBeVisible();
  expect(within(linked).getByText('Operations')).toBeVisible();
  expect(within(linked).getByText(/CRM MCP/)).toBeVisible();
  // A Console vault nobody linked isn't listed as linked.
  expect(within(linked).queryByText('Finance tools')).toBeNull();
  await expectNoAxeViolations(document.body);
});

test('create_rename_archive_vault', async () => {
  const sent = openVaults();
  const owned = await screen.findByRole('table', { name: 'Operations vaults' });
  // `default` keeps its name and isn't archived from here.
  const defaultRow = within(owned).getByText('default').closest('tr')!;
  expect(within(defaultRow).queryByRole('button', { name: /Rename/ })).toBeNull();
  expect(within(defaultRow).queryByRole('button', { name: /Archive/ })).toBeNull();
  // A vault with credentials can't be archived.
  const full = within(owned).getByText('marketing-prod').closest('tr')!;
  expect(within(full).getByRole('button', { name: 'Archive marketing-prod' })).toBeDisabled();

  fireEvent.click(screen.getByRole('button', { name: 'New vault in Operations' }));
  fireEvent.change(screen.getByLabelText('Vault name'), { target: { value: 'campaigns' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create vault' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual({
    method: 'POST',
    path: '/anthropic/vaults',
    body: { provider_id: claude.id, project_id: fixture.project.id, name: 'campaigns' },
  });
  expect(await screen.findByText('Created vault campaigns.')).toBeVisible();
  await expectNoAxeViolations(document.body);

  fireEvent.click(within(full).getByRole('button', { name: 'Rename marketing-prod' }));
  const rename = screen.getByLabelText('New name for marketing-prod');
  fireEvent.change(rename, { target: { value: 'Campaigns' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
  expect((await screen.findAllByText(/lowercase letters, digits or -,/))[0]).toBeVisible();
  fireEvent.change(rename, { target: { value: 'campaign-prod' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toEqual({
    method: 'PATCH',
    path: '/anthropic/vaults/vlt_marketing',
    body: { name: 'campaign-prod' },
  });

  const spare = within(owned).getByText('spare').closest('tr')!;
  fireEvent.click(within(spare).getByRole('button', { name: 'Archive spare' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm archive' }));
  await waitFor(() => expect(sent).toHaveLength(3));
  expect(sent[2]).toEqual({
    method: 'DELETE',
    path: '/anthropic/vaults/vlt_spare',
    body: undefined,
  });
  await expectNoAxeViolations(document.body);
});

test('link_console_vault_and_share_projects', async () => {
  const sent = openVaults();
  fireEvent.click(await screen.findByRole('button', { name: 'Link a vault' }));
  const form = screen.getByRole('form', { name: 'Link a Console vault' });
  fireEvent.change(within(form).getByLabelText('Console vault'), {
    target: { value: 'vlt_console' },
  });
  // Metadata only: names and keys, never a value.
  expect(within(form).getByText(/Ledger MCP/)).toBeVisible();
  expect(within(form).getByText(/RATES_KEY/)).toBeVisible();
  fireEvent.change(within(form).getByLabelText('Name runbooks use'), {
    target: { value: 'finance' },
  });
  fireEvent.click(within(form).getByRole('checkbox', { name: 'Operations' }));
  fireEvent.click(within(form).getByRole('checkbox', { name: 'Marketing' }));
  await expectNoAxeViolations(document.body);
  fireEvent.click(within(form).getByRole('button', { name: 'Link vault' }));
  await waitFor(() => expect(sent).toHaveLength(1));
  expect(sent[0]).toEqual({
    method: 'POST',
    path: '/anthropic/vaults/link',
    body: {
      provider_id: claude.id,
      vault_id: 'vlt_console',
      name: 'finance',
      projects: [fixture.project.id, second.id],
    },
  });

  const linked = screen.getByRole('table', { name: 'Linked Console vaults' });
  fireEvent.click(within(linked).getByRole('button', { name: 'Edit projects for shared-crm' }));
  const share = screen.getByRole('form', { name: 'Projects for shared-crm' });
  fireEvent.click(within(share).getByRole('checkbox', { name: 'Marketing' }));
  fireEvent.click(within(share).getByRole('button', { name: 'Save projects' }));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toEqual({
    method: 'PATCH',
    path: '/anthropic/vaults/vlt_crm',
    body: { projects: [fixture.project.id, second.id] },
  });

  fireEvent.click(within(linked).getByRole('button', { name: 'Unlink shared-crm' }));
  expect(screen.getByText(/Nothing in the Claude Console changes/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm unlink' }));
  await waitFor(() => expect(sent).toHaveLength(3));
  expect(sent[2]).toEqual({ method: 'DELETE', path: '/anthropic/vaults/vlt_crm', body: undefined });
  await expectNoAxeViolations(document.body);
});

test('linking and sharing are for org owners', async () => {
  openVaults('admin');
  await screen.findByRole('table', { name: 'Linked Console vaults' });
  expect(screen.queryByRole('button', { name: 'Link a vault' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Unlink shared-crm' })).toBeNull();
  expect(
    screen.getByText(/Only an organization owner can link Console vaults, rename them/),
  ).toBeVisible();
  // Admins still manage project vaults.
  expect(screen.getByRole('button', { name: 'New vault in Operations' })).toBeEnabled();
});

test('default_reserved_for_owned', async () => {
  const sent = openVaults();
  fireEvent.click(await screen.findByRole('button', { name: 'Link a vault' }));
  const form = screen.getByRole('form', { name: 'Link a Console vault' });
  fireEvent.change(within(form).getByLabelText('Console vault'), {
    target: { value: 'vlt_console' },
  });
  fireEvent.change(within(form).getByLabelText('Name runbooks use'), {
    target: { value: 'default' },
  });
  fireEvent.click(within(form).getByRole('checkbox', { name: 'Operations' }));
  fireEvent.click(within(form).getByRole('button', { name: 'Link vault' }));
  expect(
    (await within(form).findAllByText(/default is reserved for each project’s own vault/))[0],
  ).toBeVisible();

  // A project's own `default` exists already (or on first use): not created again.
  fireEvent.click(screen.getByRole('button', { name: 'New vault in Marketing' }));
  fireEvent.change(screen.getByLabelText('Vault name'), { target: { value: 'default' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create vault' }));
  expect(
    (await screen.findAllByText(/Every project already has a default vault/))[0],
  ).toBeVisible();
  expect(sent).toHaveLength(0);
  await expectNoAxeViolations(document.body);
});

test('vaults need an Anthropic provider and live only under the Anthropic runner', async () => {
  openVaults('owner', []);
  expect(await screen.findByRole('table', { name: 'Operations vaults' })).toBeVisible();
  expect(screen.getByText(/No Console vaults are linked/)).toBeVisible();
  await expectNoAxeViolations(document.body);
});
