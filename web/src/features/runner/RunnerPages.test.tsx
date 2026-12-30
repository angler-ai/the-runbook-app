// @vitest-environment jsdom
import { sectionsFor } from './navigation';
import userEvent from '@testing-library/user-event';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { BudgetTable } from './Budgets';
import { readVariables } from './Environments';
import { createMemoryHistory } from '@tanstack/react-router';
import { http, HttpResponse } from 'msw';
import { App } from '../../App';
import { sessionStore } from '../../api/token-store';
import { createAppRouter } from '../../routes/router';
import { server } from '../../test/msw/server';
import { expectNoAxeViolations } from '../../test/axe';
import * as fixture from '../../../e2e/runner/fixtures';

afterEach(() => {
  localStorage.clear();
  cleanup();
  sessionStore.clearCookieSession();
});

test('shows spend, alert threshold and the reason an environment budget blocked a step', () => {
  render(
    <BudgetTable
      timeZone="UTC"
      items={[
        {
          scope: 'environment',
          id: 'env1',
          name: 'Warehouse data',
          project_id: null,
          period: 'day',
          cap: 20,
          spend: 20,
          percentage: 100,
          alert_threshold_percent: 80,
          daily_spend: [{ date: '2026-11-22', spend_usd: 20 }],
          blocked_count: 26,
          blocked: [
            {
              step_run_id: 'step1',
              execution_id: 'run1',
              title: 'Fetch data',
              reason: 'Warehouse data daily budget reached',
            },
          ],
        },
      ]}
      projects={[]}
    />,
  );
  expect(screen.getByRole('link', { name: 'Warehouse data' })).toHaveAttribute(
    'href',
    '/runner/environments/env1#environment-budgets',
  );
  expect(screen.getByText('100%')).toBeVisible();
  expect(screen.getByText('80%')).toBeVisible();
  expect(screen.getByText('Warehouse data daily budget reached')).toBeInTheDocument();
  expect(screen.getByText('1 of 26 blocked steps')).toBeInTheDocument();
  expect(screen.getByText('Fetch data').closest('a')).toHaveAttribute(
    'href',
    '/x/run1?view=steps&step=step1',
  );
  expect(screen.getByText(/Daily spend started and ended at/)).toBeInTheDocument();
});

test('rejects reserved environment variables before saving', () => {
  const fields = new FormData();
  fields.append('env:name', 'PYTHONPATH');
  fields.append('env:value', '/work');
  expect(() => readVariables(fields, 'env')).toThrow('Variable name PYTHONPATH is reserved');
});

const setupRow = {
  project_id: fixture.project.id,
  group_id: fixture.group,
  agent_id: fixture.agent.id,
  archived: false,
  has_tool: false,
  execution_id: null,
};
const proxyReads: Record<string, unknown> = {
  '/setup-progress': { items: [setupRow] },
  '/mcp-servers': { items: fixture.existingConnections },
  '/mcp-servers/warehouse': fixture.existingConnections[1],
  '/mcp-servers/warehouse/tools': { snapshot: fixture.pinnedSnapshots.warehouse },
  '/mcp-servers/warehouse/drift': {
    latest: fixture.warehouseDiscovery,
    changes: fixture.warehouseChanges,
  },
  [`/projects/${fixture.project.id}/mcp-tools`]: { items: fixture.pickerConnections },
  '/credentials': { items: [fixture.credentialRow] },
  '/providers': { items: [fixture.provider] },
  '/profiles': { items: [fixture.profile] },
  '/environments': { items: [fixture.environment] },
  [`/environments/${fixture.environment.id}`]: fixture.environment,
  '/environment-registries': { items: ['registry.example.test'] },
  '/budgets': { items: fixture.budgetRows, time_zone: fixture.policy.time_zone },
  '/policy': fixture.policy,
  '/groups': { items: [{ group_id: fixture.group, name: 'Primary' }] },
  '/audit': fixture.audit,
  '/proposals': { items: fixture.proposals },
  [`/projects/${fixture.project.id}/agents`]: { items: [fixture.agent] },
  [`/projects/${fixture.project.id}/agents/${fixture.agent.id}`]: fixture.agent,
  [`/projects/${fixture.project.id}/agents/${fixture.agent.id}/activity`]: { recent: [] },
  '/usage': { items: [{ kind: 'model', resource_id: fixture.agent.id, cost_usd: '28.54' }] },
};

function openPage(
  path: string,
  scope = ['runner:read', 'runner:admin'],
  reads = proxyReads,
  status: Record<string, unknown> = fixture.fixtureStatus,
) {
  sessionStore.setCookieSession();
  server.use(
    http.get('*/v1/me', () =>
      HttpResponse.json({
        ...fixture.fixtureMe,
        credential: { ...fixture.fixtureMe.credential, scopes: scope },
      }),
    ),
    http.get('*/v1/orgs', () => HttpResponse.json({ items: [fixture.fixtureMe.org] })),
    http.get('*/v1/orgs/:org/projects', () =>
      HttpResponse.json({ items: [fixture.fixtureProject] }),
    ),
    http.get('*/v1/orgs/:org/users', () => HttpResponse.json({ items: [] })),
    http.get('*/v1/orgs/:org/teams', () => HttpResponse.json({ items: [] })),
    http.get('*/v1/projects/:project/members', () => HttpResponse.json({ items: [] })),
    http.get('*/v1/projects/:project/runbooks', () => HttpResponse.json({ items: [] })),
    http.get('*/v1/projects/:project/executions', () => HttpResponse.json({ items: [] })),
    http.get('*/v1/orgs/:org/runner/config-policy', () =>
      HttpResponse.json(
        { agent_config: 'propose', revision: 0 },
        { headers: { etag: '"policy-0"' } },
      ),
    ),
    http.get('*/v1/orgs/:org/runner', () => HttpResponse.json(status)),
    http.get('*/v1/runners/:install/proxy/runner/v1/*', ({ request }) => {
      const path = new URL(request.url).pathname.split('/proxy/runner/v1')[1]!;
      if (reads[path] !== undefined) return HttpResponse.json(reads[path]);
      return HttpResponse.json(
        { error: { code: 'fixture.unexpected_read', message: 'Unknown test resource' } },
        { status: 404 },
      );
    }),
  );
  const router = createAppRouter(createMemoryHistory({ initialEntries: [path] }));
  render(<App router={router} />);
  return router;
}

test.each([
  ['/runner/overview', 'Instances', 'table'],
  ['/runner/connections', 'Warehouse catalog', 'link'],
  ['/runner/connections/warehouse?tab=tools', 'Pinned tools', 'table'],
  ['/runner/models', 'Anthropic prices in USD per million tokens', 'table'],
  ['/runner/environments', 'Environments', 'table'],
  [`/runner/environments/${fixture.environment.id}`, 'Environment budgets', 'heading'],
  ['/runner/budgets', 'Shared budgets', 'table'],
  ['/runner/policy', 'Organization budgets', 'heading'],
  ['/runner/agents', 'Project agents', 'table'],
  ['/runner/audit', 'Runner audit', 'table'],
  ['/runner/credentials', 'Credentials', 'table'],
  ['/runner/proposals', 'Proposals', 'table'],
  ['/runner/agents/operations/agent_sample?tab=configuration', 'Connections and tools', 'heading'],
])('renders %s from runner resources', async (path, name, role) => {
  openPage(path);
  expect(await screen.findByRole(role, { name })).toBeVisible();
  if (path.startsWith('/runner/agents/')) {
    // Agents open inside the Runner section, which highlights its Agents page.
    expect(
      within(screen.getByRole('navigation', { name: 'Runner pages' })).getByRole('link', {
        name: 'Agents',
      }),
    ).toHaveAttribute('aria-current', 'page');
  }
});

test('the old Runner settings address opens the corresponding Runner page', async () => {
  const router = openPage('/settings/organization/runner?tab=providers');
  expect(await screen.findByRole('heading', { name: 'Models' })).toBeVisible();
  expect(router.state.location.pathname).toBe(`/runner/${fixture.group}/models`);
});

test('old project agent addresses open the agent inside the Runner section', async () => {
  const router = openPage('/p/operations/agents/agent_sample?tab=configuration');
  expect(await screen.findByRole('heading', { name: 'Connections and tools' })).toBeVisible();
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(
      `/runner/${fixture.group}/agents/operations/agent_sample`,
    ),
  );
  expect(router.state.location.search).toEqual({
    tab: 'configuration',
    project: fixture.project.slug,
  });
});

test('a runner reader can view connections without the connect action', async () => {
  openPage('/runner/connections', ['runner:read']);
  expect(await screen.findByRole('link', { name: 'Warehouse catalog' })).toBeVisible();
  expect(screen.queryByRole('link', { name: 'Connect a system' })).toBeNull();
});

test('shows the installation queue and drops the duplicate health table', async () => {
  openPage('/runner/overview');
  expect(await screen.findByText('2 queued')).toBeVisible();
  expect(screen.queryByRole('table', { name: 'Runner capacity' })).toBeNull();
});

const secondProject = {
  ...fixture.fixtureProject,
  id: 'project_other',
  slug: 'other',
  title: 'Other project',
};
const bothProjects = {
  ...fixture.fixtureStatus,
  groups: [
    { ...fixture.fixtureStatus.groups[0], projects: [fixture.project.id, secondProject.id] },
  ],
};
const secondAgent = {
  ...setupRow,
  project_id: secondProject.id,
  agent_id: 'agent_other',
  has_tool: true,
};

test('completed setup stays closed on a cold load with the only agent in the second project', async () => {
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const router = openPage(`/runner/${fixture.group}/overview`, undefined, proxyReads, bothProjects);
  server.use(
    http.get('*/v1/orgs/:org/projects', () =>
      HttpResponse.json({ items: [fixture.fixtureProject, secondProject] }),
    ),
    http.get('*/v1/runners/:install/proxy/runner/v1/setup-progress', async () => {
      markStarted();
      await gate;
      return HttpResponse.json({ items: [{ ...secondAgent, execution_id: 'exe_sample' }] });
    }),
  );

  await started;
  try {
    expect(screen.queryByRole('heading', { name: 'Setup checklist' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Setup complete' })).toBeNull();
  } finally {
    release();
  }

  const disclosure = await screen.findByText('Runner diagnostics');
  await waitFor(() => expect(disclosure.closest('details')).toHaveTextContent('6 of 6 complete'));
  expect(disclosure.closest('details')).not.toHaveAttribute('open');
  expect(screen.queryByRole('button', { name: 'Setup complete' })).toBeNull();
  expect(within(disclosure.closest('details')!).getByText('A first step ran')).not.toBeVisible();
  expect(screen.queryByRole('combobox', { name: 'Setup project' })).toBeNull();
  await expectNoAxeViolations(document.body);
  fireEvent.click(disclosure);
  expect(screen.getByRole('link', { name: 'A first agent exists' })).toHaveAttribute(
    'href',
    `/runner/${fixture.group}/agents/other`,
  );
  expect(screen.getByRole('link', { name: 'A first step ran' })).toHaveAttribute(
    'href',
    '/x/exe_sample',
  );
  fireEvent.keyDown(screen.getByRole('button', { name: /Project: Operations/ }), {
    key: 'ArrowDown',
  });
  fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(secondProject.title) }));
  await waitFor(() =>
    expect(router.state.location.search).toEqual({ project: secondProject.slug }),
  );
  expect(await screen.findByText('6 of 6 complete')).toBeVisible();
});

test('counts a tool only in the second project and a success from a different agent', async () => {
  openPage(
    `/runner/${fixture.group}/overview?project=operations`,
    undefined,
    {
      ...proxyReads,
      '/setup-progress': {
        items: [setupRow, secondAgent, { ...setupRow, agent_id: 'ran', execution_id: 'exe_old' }],
      },
    },
    bothProjects,
  );
  server.use(
    http.get('*/v1/orgs/:org/projects', () =>
      HttpResponse.json({ items: [fixture.fixtureProject, secondProject] }),
    ),
  );
  fireEvent.click(await screen.findByText('Runner diagnostics'));
  await screen.findByText('6 of 6 complete');
  expect(screen.getByRole('link', { name: 'A first step ran' })).toHaveAttribute(
    'href',
    '/x/exe_old',
  );
  expect(
    screen.getByRole('link', { name: 'An agent can use a shared tool' }).closest('li'),
  ).toHaveTextContent('Done');
});

test('a guided setup link still requires its project, agent and connection', async () => {
  openPage(
    `/runner/${fixture.group}/overview?project=operations&agent=${fixture.agent.id}&connection=warehouse`,
    undefined,
    proxyReads,
    bothProjects,
  );
  server.use(
    http.get('*/v1/orgs/:org/projects', () =>
      HttpResponse.json({ items: [fixture.fixtureProject, secondProject] }),
    ),
    http.get('*/v1/runners/:install/proxy/runner/v1/setup-progress', ({ request }) =>
      HttpResponse.json({
        items: [
          {
            ...setupRow,
            has_tool: new URL(request.url).searchParams.get('connection') === 'warehouse',
          },
          { ...setupRow, agent_id: 'another', execution_id: 'exe_wrong' },
          { ...secondAgent, execution_id: 'exe_other' },
        ],
      }),
    ),
  );
  const tool = await screen.findByRole('link', { name: 'An agent can use a shared tool' });
  expect(tool.closest('li')).toHaveTextContent('Done');
  expect(tool).toHaveAttribute(
    'href',
    `/runner/${fixture.group}/agents/operations/${fixture.agent.id}?tab=configuration&connection=warehouse#agent-tools`,
  );
  expect(screen.getByRole('link', { name: 'A first step ran' })).toHaveAttribute(
    'href',
    '/p/operations/runbooks',
  );
});

test.each([
  ['connections', 'https://warehouse.example.test/mcp'],
  ['connections', 'warehouse.example.test'],
  ['credentials', 'warehouse.example.test'],
])('wraps the full destination in stacked %s tables (%s)', async (page, host) => {
  openPage('/runner/' + page);
  const value = await screen.findByTitle(host);
  expect(value).toHaveTextContent(host);
  expect(value).toHaveClass('wrap-anywhere');
  if (page === 'connections') expect(value).not.toHaveClass('md:truncate');
  else expect(value).toHaveClass('md:truncate');
  expect(value).not.toHaveClass('truncate');
});

test('uses a neutral sign-in pill for public connections', async () => {
  openPage('/runner/connections');
  const card = await screen.findByRole('link', { name: /Warehouse catalog/ });
  expect(
    within(card.closest('tr')!).getByText('No sign-in needed').closest('[data-slot="status-pill"]'),
  ).toHaveAttribute('data-status', 'skipped');
  expect(within(card.closest('tr')!).getByText('Per tool')).toBeVisible();
});

test('shows pinned schemas and changes from the latest discovery after a direct visit', async () => {
  openPage('/runner/connections/warehouse?tab=tools');
  const table = await screen.findByRole('table', { name: 'Pinned tools' });
  expect(within(table).getByText('update_page')).toBeVisible();
  expect(within(table).getAllByText('Input schema')).toHaveLength(2);
  expect(await screen.findByRole('heading', { name: 'Changes since pin' })).toBeVisible();
  expect(screen.getByText('Added')).toBeVisible();
  expect(screen.getByText('Removed')).toBeVisible();
  fireEvent.click(screen.getByText('Changed'));
  expect(screen.getByText('Input schema changed')).toBeVisible();
  expect(screen.getByText(/"required":/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Review discovered tools' }));
  expect(await screen.findByRole('table', { name: 'Discovered tools' })).toBeVisible();
  expect(screen.getByRole('checkbox', { name: 'Allow list_sources' })).not.toBeChecked();
});

test('loads grouped project tool choices without visiting a connection first', async () => {
  openPage('/p/operations/agents/agent_sample?tab=configuration');
  const group = await screen.findByRole('checkbox', { name: 'GitHub read-only' });
  fireEvent.click(group);
  const tool = screen.getByRole('checkbox', { name: /search_repositories/ });
  expect(tool).toBeVisible();
  expect(tool.closest('label')).toHaveTextContent('Read');
  expect(screen.queryByRole('checkbox', { name: /update_page/ })).toBeNull();
});

test('a saved tool removed from the pin can still be removed from the agent', async () => {
  const agent = {
    ...fixture.agent,
    config: {
      ...fixture.agent.config,
      mcp: [{ server_id: 'warehouse', tool: 'retired_search' }],
    },
  };
  openPage('/p/operations/agents/agent_sample?tab=configuration', undefined, {
    ...proxyReads,
    [`/projects/${fixture.project.id}/agents/${agent.id}`]: agent,
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Remove retired_search' }));
  expect(screen.queryByText('retired_search')).toBeNull();
});

test('audit search matches the displayed resource name', async () => {
  openPage('/runner/audit');
  const audit = within(await screen.findByRole('table', { name: 'Runner audit' }));
  expect(audit.getByText('MCP server')).toBeVisible();
  fireEvent.change(screen.getByRole('searchbox', { name: 'Filter audit events' }), {
    target: { value: 'MCP server' },
  });
  expect(screen.getByText('Pinned connection tools')).toBeVisible();
  expect(screen.queryByText('Environment updated')).toBeNull();
});

test('the budgets page follows the cursor to show more budgets', async () => {
  const [first, ...rest] = fixture.budgetRows;
  openPage('/runner/budgets');
  server.use(
    http.get('*/v1/runners/:install/proxy/runner/v1/budgets', ({ request }) => {
      const cursor = new URL(request.url).searchParams.get('cursor');
      if (cursor === 'page-2')
        return HttpResponse.json({
          items: rest,
          time_zone: fixture.policy.time_zone,
          next_cursor: null,
        });
      return HttpResponse.json({
        items: [first],
        time_zone: fixture.policy.time_zone,
        next_cursor: 'page-2',
      });
    }),
  );
  const more = await screen.findByRole('button', { name: 'Show more budgets' });
  const rows = () =>
    screen
      .getAllByRole('table', { name: /budgets/i })
      .reduce((total, table) => total + within(table).getAllByRole('row').length - 1, 0);
  const before = rows();
  fireEvent.click(more);
  await waitFor(() => expect(rows()).toBe(before + rest.length));
  expect(screen.queryByRole('button', { name: 'Show more budgets' })).toBeNull();
});

test('R01 bulk read labeling cannot prevent blocking a write tool', async () => {
  openPage('/runner/connections/warehouse?tab=tools', undefined, {
    ...proxyReads,
    '/mcp-servers/warehouse': { ...fixture.existingConnections[1], never_allowed: [] },
  });
  const tool = await screen.findByLabelText('Classification for update_page');
  fireEvent.click(screen.getByRole('button', { name: 'Label all read' }));
  expect(tool).toHaveValue('write');
  fireEvent.change(tool, { target: { value: 'read' } });
  fireEvent.click(screen.getByRole('button', { name: 'Block all writes' }));
  expect(screen.getByRole('checkbox', { name: 'Allow update_page' })).not.toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Save tool access' }));
  expect(screen.getByRole('dialog', { name: 'Review tool access' })).toHaveTextContent(
    'update_page · Allowed → Blocked',
  );
});

test('R03 and R15 keep the preset group mounted and protocol controls in Advanced', async () => {
  openPage('/runner/connections/new');
  const notion = await screen.findByRole('radio', { name: /Notion/ });
  const meta = screen.getByRole('radio', { name: /Meta Ads/ });
  fireEvent.click(meta);
  expect(notion).toBeInTheDocument();
  expect(meta).toBeChecked();
  expect(screen.getByText('Advanced')).toBeVisible();
  expect(screen.getByLabelText('Transport').closest('details')).not.toHaveAttribute('open');
});

test('R05 previews a project cap removal before saving', async () => {
  openPage('/runner/policy');
  const cap = await screen.findByRole('textbox', { name: 'Operations monthly cap' });
  fireEvent.change(cap, { target: { value: '' } });
  fireEvent.click(screen.getAllByRole('button', { name: 'Save limits' })[0]!);
  expect(await screen.findByRole('dialog', { name: 'Review budget increases' })).toHaveTextContent(
    'Operations',
  );
});

test('R06 previews registry additions and removals', async () => {
  openPage('/runner/environments');
  fireEvent.change(await screen.findByLabelText('Registry hostnames'), {
    target: { value: 'next.example.test' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save registries' }));
  const dialog = await screen.findByRole('dialog', { name: 'Review registry access' });
  expect(dialog).toHaveTextContent('Add next.example.test');
  expect(dialog).toHaveTextContent('Remove registry.example.test');
});

test('R08 associates and focuses the invalid scoped budget field', async () => {
  openPage('/runner/policy');
  const cap = await screen.findByRole('textbox', { name: 'Operations daily cap' });
  fireEvent.change(cap, { target: { value: '-1' } });
  fireEvent.click(screen.getAllByRole('button', { name: 'Save limits' })[0]!);
  await waitFor(() => expect(cap).toHaveFocus());
  expect(cap).toHaveAttribute('aria-invalid', 'true');
  expect(cap).toHaveAccessibleDescription(/Operations.*Daily cap.*between 0/i);
});

test('R09 groups Runner destinations', async () => {
  openPage('/runner/overview');
  const nav = await screen.findByRole('navigation', { name: 'Runner pages' });
  expect(within(nav).getByRole('group', { name: 'Resources' })).toBeInTheDocument();
  const agents = within(nav).getByRole('group', { name: 'This runner' });
  expect(within(agents).getByRole('link', { name: 'Agents' })).toHaveAttribute(
    'href',
    `/runner/${fixture.group}/agents?project=operations`,
  );
  expect(within(agents).getByRole('link', { name: 'Proposals' })).toHaveAttribute(
    'href',
    `/runner/${fixture.group}/proposals?project=operations`,
  );
});

test('R10 filters pinned tools by name without changing tool access', async () => {
  openPage('/runner/connections/warehouse?tab=tools');
  const search = await screen.findByRole('searchbox', { name: 'Search tools' });
  fireEvent.change(search, { target: { value: 'update_page' } });
  expect(screen.getByRole('checkbox', { name: 'Allow update_page' })).toBeInTheDocument();
  expect(screen.queryByRole('checkbox', { name: 'Allow search' })).toBeNull();
});

test('R11 shows a retry when the connection credential inventory fails', async () => {
  openPage('/runner/connections', undefined, { ...proxyReads, '/credentials': undefined });
  expect(await screen.findByText('Host connections could not be loaded.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Retry credentials' })).toBeVisible();
  expect(screen.getByRole('link', { name: 'Warehouse catalog' })).toBeVisible();
});

test('R13 offers the pending digest for the cluster operator', async () => {
  openPage(`/runner/environments/${fixture.environment.id}`);
  expect(
    await screen.findByRole('button', { name: 'Copy digest for cluster operator' }),
  ).toBeVisible();
  expect(screen.getByText(/before running/)).toBeVisible();
});

test('the list flags an unapproved installation image', async () => {
  openPage('/runner/environments', undefined, {
    ...proxyReads,
    '/environments': { items: [{ ...fixture.environment, image: null, image_approved: false }] },
  });
  expect(await screen.findByText('Not yet approved for this cluster')).toBeVisible();
});

test('an unapproved installation image offers a digest update', async () => {
  const environment = { ...fixture.environment, image: null, image_approved: false };
  const path = `/environments/${environment.id}`;
  const update = vi.fn(() => HttpResponse.json(environment));
  server.use(http.post(`*/v1/runners/:install/proxy/runner/v1${path}/resolve-digest`, update));
  openPage(`/runner${path}`, undefined, { ...proxyReads, [path]: environment });
  expect(await screen.findByText('Not yet approved for this cluster')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Update to latest' }));
  await waitFor(() => expect(update).toHaveBeenCalledOnce());
});

test('R16 gives environment budgets a local link and a persistent save action', async () => {
  openPage(`/runner/environments/${fixture.environment.id}`);
  const sections = await screen.findByRole('navigation', { name: 'Environment sections' });
  expect(within(sections).getByRole('link', { name: 'Budgets' })).toHaveAttribute(
    'href',
    '#environment-budgets',
  );
  expect(screen.getByRole('button', { name: 'Save environment' }).parentElement).toHaveClass(
    'sticky',
  );
});

test('R04 carries the provider destination into the inline key form and preserves its draft', async () => {
  openPage('/runner/models');
  fireEvent.click(await screen.findByRole('button', { name: 'Add provider' }));
  fireEvent.change(screen.getByLabelText('Provider name'), {
    target: { value: 'Operations models' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Add provider key' }));
  const dialog = await screen.findByRole('dialog', { name: 'Add provider key' });
  expect(dialog).toHaveTextContent('https://api.anthropic.com');
  expect(within(dialog).getByLabelText('API key')).toBeVisible();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  expect(screen.getByLabelText('Provider name')).toHaveValue('Operations models');
});

test('R12 shows which workspace and project an OAuth disconnect affects', async () => {
  const credential = {
    ...fixture.credentialRow,
    id: 'oauth-warehouse',
    name: 'Warehouse OAuth',
    type: 'mcp-oauth',
    status: 'active',
    sharing: { projects: [fixture.project.id] },
    config: { url: 'https://warehouse.example.test/mcp', issuer: 'https://warehouse.example.test' },
    oauth_status: { connected_account: 'Northstar workspace' },
  };
  openPage('/runner/connections/warehouse', undefined, {
    ...proxyReads,
    '/mcp-servers/warehouse': { ...fixture.existingConnections[1], credential_id: credential.id },
    [`/credentials/${credential.id}`]: credential,
  });
  fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }));
  const impact = screen.getByRole('group', { name: 'Disconnect impact' });
  expect(impact).toHaveTextContent('Northstar workspace');
  expect(impact).toHaveTextContent('Operations');
  expect(impact).toHaveTextContent('Future calls that need this sign-in will fail');
});

test('R02 requires and saves the guided tool and credential, then links to its checklist', async () => {
  const connection = { ...fixture.existingConnections[1], credential_id: fixture.credentialRow.id };
  const credential = {
    ...fixture.credentialRow,
    name: 'Warehouse sign-in',
    delivery: ['mcp', 'proxy'],
  };
  const agent = { ...fixture.agent, config: { ...fixture.agent.config, mcp: [] } };
  const detail = `/projects/${fixture.project.id}/agents/${agent.id}`;
  openPage('/p/operations/agents/agent_sample?tab=configuration&connection=warehouse', undefined, {
    ...proxyReads,
    [detail]: agent,
    '/mcp-servers': { items: [connection] },
    '/credentials': { items: [credential] },
    [detail + '/tool-calls']: { items: [] },
  });
  let saved: unknown;
  server.use(
    http.patch('*/v1/runners/:install/proxy/runner/v1' + detail, async ({ request }) => {
      saved = await request.json();
      return HttpResponse.json(agent);
    }),
  );
  await screen.findByRole('heading', { name: 'Set up Warehouse catalog for warehouse-checker' });
  fireEvent.click(await screen.findByRole('checkbox', { name: /search/ }));
  const grant = await screen.findByRole('checkbox', { name: /Warehouse sign-in · MCP/ });
  fireEvent.click(screen.getByRole('button', { name: 'Save configuration' }));
  await waitFor(() => expect(grant).toHaveFocus());
  expect(saved).toBeUndefined();
  fireEvent.click(grant);
  fireEvent.click(screen.getByRole('button', { name: 'Save configuration' }));
  expect(
    await screen.findByText('Agent warehouse-checker can now use Warehouse catalog search.'),
  ).toBeVisible();
  expect(saved).toMatchObject({
    mcp: [{ server_id: 'warehouse', tool: 'search' }],
    credentials: expect.arrayContaining([{ credential_id: credential.id, delivery: 'mcp' }]),
  });
});

test('shows archived transcript entries with the read-only date', async () => {
  openPage('/p/operations/agents/transcripts/step_archive', undefined, {
    ...proxyReads,
    '/transcripts/step_archive': {
      items: [{ seq: 1, claim_id: 'claim', entry: 'Archived output' }],
      archived: true,
      archived_at: '2026-11-23',
    },
  });
  const entries = await screen.findByRole('table', { name: 'Transcript entries' });
  expect(within(entries).getByText('Archived output')).toBeVisible();
  expect(screen.getByText('Archived on 2026-11-23; read-only.')).toBeVisible();
});

test('overview_lists_both_runners_with_kind', async () => {
  const status = {
    ...fixture.fixtureStatus,
    groups: [
      { id: fixture.group, name: 'Primary', kind: 'native', projects: [fixture.project.id] },
      {
        id: 'group_anthropic',
        name: 'Claude group',
        kind: 'anthropic',
        projects: [fixture.project.id],
      },
    ],
    runners: [
      {
        id: 'runner_native',
        group_id: fixture.group,
        kind: 'native',
        name: 'US West',
        status: 'ready',
        running: 1,
        capacity: 12,
        version: '0.1.1',
      },
      {
        id: 'runner_anthropic',
        group_id: 'group_anthropic',
        kind: 'anthropic',
        name: 'Claude',
        status: 'ready',
        running: 0,
        capacity: 4,
        version: '0.2.0',
      },
    ],
  };
  // Each runner's root lists its own runners by name.
  const reads = {
    ...proxyReads,
    '/providers': { items: [{ ...fixture.provider, type: 'anthropic-api' }] },
  };
  openPage('/runner/overview', undefined, reads, status);
  let runners = await screen.findByRole('table', { name: 'Instances' });
  expect(await within(runners).findByText('US West')).toBeVisible();
  expect(within(runners).queryByText('Claude')).toBeNull();
  expect(within(runners).queryByRole('columnheader', { name: 'Group' })).toBeNull();
  expect(within(runners).getByRole('columnheader', { name: 'Last heartbeat' })).toBeVisible();
  await expectNoAxeViolations(document.body);
  cleanup();
  openPage('/runner/group_anthropic/overview', undefined, reads, status);
  runners = await screen.findByRole('table', { name: 'Instances' });
  expect(await within(runners).findByText('Claude')).toBeVisible();
  expect(within(runners).queryByText('US West')).toBeNull();
  expect(within(runners).getByText('0.2.0')).toBeVisible();
  await expectNoAxeViolations(document.body);
});

test('provider_form_offers_claude_api_and_google_cloud', async () => {
  openPage('/runner/models');
  fireEvent.click(await screen.findByRole('button', { name: 'Add provider' }));
  expect(screen.getByRole('option', { name: 'Claude API' })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'Claude on Google Cloud' })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Provider preset'), {
    target: { value: 'anthropic-google-cloud' },
  });
  expect(screen.getByDisplayValue('claude-sonnet-5-5')).toBeVisible();
  expect(screen.getByDisplayValue('claude-sonnet-5-6')).toBeVisible();
  expect(await screen.findByText(/Marketplace subscription/)).toBeVisible();
  expect(screen.getByLabelText('Workspace ID')).toBeVisible();
  await expectNoAxeViolations(document.body);
});

test('google_cloud_provider_requires_workspace_id', async () => {
  openPage('/runner/models');
  fireEvent.click(await screen.findByRole('button', { name: 'Add provider' }));
  fireEvent.change(screen.getByLabelText('Provider preset'), {
    target: { value: 'anthropic-google-cloud' },
  });
  fireEvent.change(screen.getByLabelText('Provider name'), { target: { value: 'Claude GCP' } });
  fireEvent.change(screen.getByLabelText('Google Cloud project ID'), {
    target: { value: 'claude-fixture-project' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save provider and choose a model' }));
  expect(
    (await screen.findAllByText(/Workspace ID must start with wrkspc_/)).length,
  ).toBeGreaterThan(0);
  await expectNoAxeViolations(document.body);
});

test('claude_api_provider_requires_workspace_id', async () => {
  openPage('/runner/models');
  fireEvent.click(await screen.findByRole('button', { name: 'Add provider' }));
  fireEvent.change(screen.getByLabelText('Provider preset'), {
    target: { value: 'anthropic-api' },
  });
  const workspace = screen.getByLabelText('Workspace ID');
  expect(screen.getByText('Use a dedicated workspace, not the Default Workspace.')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Provider name'), { target: { value: 'Claude API' } });
  const save = () =>
    fireEvent.click(screen.getByRole('button', { name: 'Save provider and choose a model' }));
  save();
  expect(
    (await screen.findAllByText(/Workspace ID must start with wrkspc_/)).length,
  ).toBeGreaterThan(0);
  for (const value of ['default', 'Default Workspace', 'wrkspc_']) {
    fireEvent.change(workspace, { target: { value } });
    save();
    expect(
      (await screen.findAllByText(/Workspace ID must start with wrkspc_/)).length,
    ).toBeGreaterThan(0);
  }
  await expectNoAxeViolations(document.body);
});

test('environment_sandbox_select_only_for_anthropic_group', async () => {
  const anthropicStatus = {
    ...fixture.fixtureStatus,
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
  openPage(
    `/runner/environments/${fixture.environment.id}`,
    undefined,
    proxyReads,
    anthropicStatus,
  );
  expect(await screen.findByLabelText('Sandbox')).toBeVisible();
  expect(screen.getByRole('option', { name: 'Anthropic cloud' })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: 'Self-hosted (our cluster)' })).toBeInTheDocument();
  await expectNoAxeViolations(document.body);
  cleanup();
  sessionStore.clearCookieSession();
  openPage(`/runner/environments/${fixture.environment.id}`);
  expect(await screen.findByRole('heading', { name: 'Environment budgets' })).toBeVisible();
  expect(screen.queryByLabelText('Sandbox')).toBeNull();
  await expectNoAxeViolations(document.body);
});

test('policy_toggles_default_off', async () => {
  openPage('/runner/policy', undefined, proxyReads, anthropicStatus);
  const webTools = await screen.findByRole('checkbox', { name: /Web search and fetch/ });
  const network = screen.getByRole('checkbox', { name: /Unrestricted network/ });
  expect(webTools).not.toBeChecked();
  expect(network).not.toBeChecked();
  await expectNoAxeViolations(document.body);
});

/** Opens the policy page and records what its first form saves. */
function savePolicy(status: Record<string, unknown> = fixture.fixtureStatus) {
  const saved: Record<string, unknown>[] = [];
  openPage('/runner/policy', undefined, proxyReads, status);
  server.use(
    http.put('*/v1/runners/:install/proxy/runner/v1/policy', async ({ request }) => {
      saved.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json(fixture.policy);
    }),
  );
  return saved;
}

test('policy_shows_and_sends_anthropic_settings_only_with_an_anthropic_group', async () => {
  const saved = savePolicy();
  expect(await screen.findByRole('heading', { name: 'Organization budgets' })).toBeVisible();
  expect(screen.queryByRole('checkbox', { name: /Web search and fetch/ })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: /Unrestricted network/ })).toBeNull();
  expect(screen.queryByText('Anthropic runner')).toBeNull();
  fireEvent.click(screen.getAllByRole('button', { name: 'Save limits' })[0]!);
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).not.toHaveProperty('anthropic_web_tools');
  expect(saved[0]).not.toHaveProperty('anthropic_cloud_unrestricted_network');
  cleanup();
  sessionStore.clearCookieSession();

  const withAnthropic = savePolicy(anthropicStatus);
  fireEvent.click(await screen.findByRole('checkbox', { name: /Web search and fetch/ }));
  const zone = screen.getByLabelText('Budget time zone');
  fireEvent.change(zone, { target: { value: 'UTC' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save agent access' }));
  await waitFor(() => expect(withAnthropic).toHaveLength(1));
  expect(zone).toHaveValue('UTC');
  expect(withAnthropic[0]).toEqual({
    anthropic_web_tools: true,
    anthropic_cloud_unrestricted_network: false,
  });
});

test('saving limits preserves server access and unsaved checkbox edits', async () => {
  const saved = savePolicy(anthropicStatus);
  const tools = await screen.findByRole('checkbox', { name: /Web search and fetch/ });
  fireEvent.click(tools);
  fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).toMatchObject({ org_concurrency: 20 });
  for (const key of [
    'id',
    'updated_at',
    'anthropic_web_tools',
    'anthropic_cloud_unrestricted_network',
  ])
    expect(saved[0]).not.toHaveProperty(key);
  expect(tools).toBeChecked();
  expect(screen.queryByRole('heading', { name: /^Only / })).toBeNull();
});

test('clearing_an_organization_cap_sends_null', async () => {
  const saved = savePolicy();
  await screen.findByRole('heading', { name: 'Organization budgets' });
  const cap = document.querySelector<HTMLInputElement>('input[name="org:cost_per_day_usd"]')!;
  expect(cap).toHaveValue('60');
  fireEvent.change(cap, { target: { value: '' } });
  fireEvent.click(screen.getAllByRole('button', { name: 'Save limits' })[0]!);
  const dialog = await screen.findByRole('dialog', { name: 'Review budget increases' });
  fireEvent.click(within(dialog).getByRole('button', { name: /^Remove/ }));
  await waitFor(() => expect(saved).toHaveLength(1));
  // A cleared cap is sent as null, which removes it; the others keep their values.
  expect(saved[0]).toMatchObject({
    org_cost_per_day_usd: null,
    org_cost_per_month_usd: 1200,
    org_concurrency: 20,
  });
});

test('changing_vertex_provider_to_claude_api_sends_null_cloud_fields', async () => {
  const vertexProvider = {
    id: 'prov_vertex',
    name: 'Vertex Claude',
    type: 'vertex',
    auth: 'attached',
    endpoint:
      'https://aiplatform.googleapis.com/v1/projects/claude-fixture-project/locations/global/publishers/anthropic/models',
    credential_id: null,
    project_id: 'claude-fixture-project',
    region: 'global',
    workspace_id: null,
    models: [{ id: 'claude-sonnet-5-5', input_usd_per_million: 2, output_usd_per_million: 10 }],
    sharing: { projects: 'all' },
  };
  const apiKey = {
    id: 'key_claude',
    name: 'Claude key',
    type: 'api-key',
    groups: [fixture.group],
    status: 'active',
    label: 'destructive',
    delivery: ['proxy'],
    sharing: { projects: [fixture.project.id] },
    config: { hosts: ['api.anthropic.com'], header_name: 'x-api-key', header_format: '{}' },
    secret_meta: {},
  };
  let saved: Record<string, unknown> | undefined;
  openPage('/runner/models', undefined, {
    ...proxyReads,
    '/providers': { items: [vertexProvider] },
    '/credentials': { items: [apiKey] },
  });
  server.use(
    http.patch('*/v1/runners/:install/proxy/runner/v1/providers/:id', async ({ request }) => {
      saved = (await request.json()) as Record<string, unknown>;
      return HttpResponse.json(vertexProvider);
    }),
  );
  const card = await screen.findByRole('region', { name: 'Vertex Claude' });
  expect(within(card).getByRole('heading', { name: 'Vertex Claude' })).toBeVisible();
  fireEvent.click(within(card).getByRole('button', { name: /Edit/ }));
  fireEvent.change(screen.getByLabelText('Provider preset'), {
    target: { value: 'anthropic-api' },
  });
  fireEvent.change(screen.getByLabelText('API key credential'), {
    target: { value: 'key_claude' },
  });
  fireEvent.change(screen.getByLabelText('Workspace ID'), { target: { value: 'wrkspc_runbook' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(saved).toBeDefined());
  expect(saved).toMatchObject({
    type: 'anthropic-api',
    auth: 'stored',
    credential_id: 'key_claude',
    project_id: null,
    workspace_id: 'wrkspc_runbook',
    region: null,
  });
  await expectNoAxeViolations(document.body);
});

const anthropicStatus = {
  ...fixture.fixtureStatus,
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

test('environment_switch_to_cloud_sends_null_environment_key', async () => {
  const env = {
    ...fixture.environment,
    sandbox: 'self_hosted' as const,
    environment_key_credential_id: 'env_key_old',
  };
  let saved: Record<string, unknown> | undefined;
  openPage(
    `/runner/environments/${fixture.environment.id}`,
    undefined,
    { ...proxyReads, [`/environments/${fixture.environment.id}`]: env },
    anthropicStatus,
  );
  server.use(
    http.patch('*/v1/runners/:install/proxy/runner/v1/environments/:id', async ({ request }) => {
      saved = (await request.json()) as Record<string, unknown>;
      return HttpResponse.json(env);
    }),
  );
  fireEvent.change(await screen.findByLabelText('Sandbox'), { target: { value: 'cloud' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save environment' }));
  await waitFor(() => expect(saved).toBeDefined());
  expect(saved).toMatchObject({ sandbox: 'cloud', environment_key_credential_id: null });
  await expectNoAxeViolations(document.body);
});

/** A vault identity and ingest key, generated per test, so the real seal flow runs against MSW. */
async function vaultFixture() {
  const { lengthPrefixed, toBase64Url } = await import('./encoding');
  const { credentialBindingHash } = await import('./destination-binding');
  const { sealSuite } = await import('./seal-client');
  const identity = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const identityKey = toBase64Url(
    new Uint8Array(await crypto.subtle.exportKey('raw', identity.publicKey)),
  );
  const sign = async (fields: string[]) =>
    toBase64Url(
      new Uint8Array(
        await crypto.subtle.sign(
          'Ed25519',
          identity.privateKey,
          new Uint8Array(lengthPrefixed(fields)),
        ),
      ),
    );
  const suite = sealSuite();
  const kem = await suite.kem.generateKeyPair();
  const ingestPublic = toBase64Url(
    new Uint8Array(await suite.kem.serializePublicKey(kem.publicKey)),
  );
  const expires = '2099-01-01T00:00:00Z';
  const ingest = {
    ingest_key_id: 'key_1',
    public_key: ingestPublic,
    expires_at: expires,
    org_id: fixture.org,
    install_id: fixture.install,
    identity_signature: await sign([
      'runbook-runner/ingest-key/v1',
      fixture.org,
      fixture.install,
      'key_1',
      ingestPublic,
      expires,
    ]),
  };
  const bodies: {
    credential?: Record<string, unknown>;
    secret?: Record<string, unknown>;
    names: string[];
  } = { names: [] };
  // Credential names are unique in the organization (another admin's identical name is a conflict).
  const taken = new Set<string>();
  const handlers = [
    http.post('*/v1/runners/:install/proxy/runner/v1/credentials', async ({ request }) => {
      const credential = (await request.json()) as Record<string, unknown>;
      bodies.credential = credential;
      const name = String(credential.name);
      if (taken.has(name))
        return HttpResponse.json(
          {
            error: { code: 'credential.name_conflict', message: 'credential name already exists' },
          },
          { status: 409 },
        );
      taken.add(name);
      bodies.names.push(name);
      const id = bodies.names.length === 1 ? 'env_key_cred' : `env_key_cred_${bodies.names.length}`;
      const hash = await credentialBindingHash(
        credential as unknown as Parameters<typeof credentialBindingHash>[0],
      );
      const receipt = await sign([
        'runbook-runner/credential-create/v1',
        fixture.org,
        fixture.install,
        id,
        name,
        hash,
        String(credential.label),
        JSON.stringify((credential.sharing as { projects: unknown }).projects),
      ]);
      return HttpResponse.json({
        id,
        secret_meta: {},
        type: credential.type,
        config: credential.config,
        groups: credential.groups,
        creation_receipt: receipt,
      });
    }),
    http.get('*/v1/runners/:install/proxy/runner/v1/ingest-key', () => HttpResponse.json(ingest)),
    http.post(
      '*/v1/runners/:install/proxy/runner/v1/credentials/:id/secrets/:field',
      async ({ request }) => {
        bodies.secret = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({});
      },
    ),
  ];
  return { identityKey, handlers, bodies, taken };
}

const claudeProvider = { id: 'provider_claude', name: 'Claude API', type: 'anthropic-api' };
const selfHostedPath = `/environments/${fixture.selfHostedEnvironment.id}`;
const selfHostedReads = {
  ...proxyReads,
  '/providers': { items: [claudeProvider] },
  [selfHostedPath]: fixture.selfHostedEnvironment,
};

test('create_form_has_no_key_field', async () => {
  openPage(
    '/runner/environments/new',
    undefined,
    { ...proxyReads, '/providers': { items: [claudeProvider] } },
    anthropicStatus,
  );
  fireEvent.change(await screen.findByLabelText('Sandbox'), { target: { value: 'self_hosted' } });
  expect(screen.queryByLabelText('Environment key')).toBeNull();
  expect(screen.queryByLabelText('Environment key credential')).toBeNull();
  expect(screen.queryByText(/Claude Console/)).toBeNull();
  await expectNoAxeViolations(document.body);
});

test('self_hosted_environment_shows_creating_then_key_prompt', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    let reads = 0;
    const creating = {
      ...fixture.selfHostedEnvironment,
      managed_agents_environments: [
        {
          provider_id: 'provider_claude',
          ma_environment_id: null,
          key_bound: false,
          key_problem: null,
          state: 'creating',
        },
      ],
    };
    openPage('/runner' + selfHostedPath, undefined, selfHostedReads, anthropicStatus);
    server.use(
      http.get(`*/v1/runners/:install/proxy/runner/v1${selfHostedPath}`, () => {
        reads += 1;
        return HttpResponse.json(reads < 2 ? creating : fixture.selfHostedEnvironment);
      }),
    );
    expect(await screen.findByText('Creating the Anthropic environment…')).toBeVisible();
    expect(screen.queryByLabelText('Environment key')).toBeNull();
    await expectNoAxeViolations(document.body);
    // The page polls every 5 seconds while the environment is being created.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await screen.findByLabelText('Environment key')).toBeVisible();
    const prompt = screen.getByRole('region', { name: 'Anthropic environment' });
    expect(prompt).toHaveTextContent(
      'Generate an environment key for env_01queue in the Claude Console, then paste it here.',
    );
    expect(within(prompt).getByText('env_01queue').tagName).toBe('CODE');
    expect(screen.queryByText('Creating the Anthropic environment…')).toBeNull();
    expect(reads).toBe(2);
    await expectNoAxeViolations(document.body);
  } finally {
    vi.useRealTimers();
  }
});

test('pasting_key_binds_it_to_the_shown_environment', async () => {
  const vault = await vaultFixture();
  let patched: Record<string, unknown> | undefined;
  const ready = {
    ...fixture.selfHostedEnvironment,
    environment_key_credential_id: 'env_key_cred',
    environment_key_ma_environment_id: 'env_01queue',
    managed_agents_environments: [
      {
        provider_id: 'provider_claude',
        ma_environment_id: 'env_01queue',
        key_bound: true,
        key_problem: null,
        state: 'ready',
      },
    ],
  };
  openPage('/runner' + selfHostedPath, undefined, selfHostedReads, {
    ...anthropicStatus,
    vault_identity_key: vault.identityKey,
  });
  server.use(
    ...vault.handlers,
    // After the binding, the environment reads as ready.
    http.get(`*/v1/runners/:install/proxy/runner/v1${selfHostedPath}`, () =>
      HttpResponse.json(patched ? ready : fixture.selfHostedEnvironment),
    ),
    http.patch(`*/v1/runners/:install/proxy/runner/v1${selfHostedPath}`, async ({ request }) => {
      patched = (await request.json()) as Record<string, unknown>;
      return HttpResponse.json(ready);
    }),
  );
  const fakeKey = ['env', 'key', 'value', 'for', 'this', 'test'].join('-');
  fireEvent.change(await screen.findByLabelText('Environment key'), {
    target: { value: fakeKey },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
  await waitFor(() => expect(patched).toBeDefined());
  // The key is sealed for the vault as an api-key for the Anthropic group, then bound to the queue shown.
  expect(vault.bodies.credential).toMatchObject({
    type: 'api-key',
    groups: [fixture.group],
    sharing: { projects: 'none' },
  });
  expect(vault.bodies.names[0]).toContain('environment key for env_01queue');
  expect(patched).toEqual({
    environment_key_credential_id: 'env_key_cred',
    environment_key_ma_environment_id: 'env_01queue',
  });
  expect(JSON.stringify(patched)).not.toContain(fakeKey);
  expect(JSON.stringify(vault.bodies.credential)).not.toContain(fakeKey);
  expect(JSON.stringify(vault.bodies.secret)).not.toContain(fakeKey);
  expect(await screen.findByText('Environment key saved.')).toBeVisible();
  expect(screen.queryByLabelText('Environment key')).toBeNull();
  await expectNoAxeViolations(document.body);
});

test('a_ready_environment_offers_replace_key', async () => {
  openPage(
    '/runner' + selfHostedPath,
    undefined,
    {
      ...selfHostedReads,
      [selfHostedPath]: {
        ...fixture.selfHostedEnvironment,
        managed_agents_environments: [
          {
            provider_id: 'provider_claude',
            ma_environment_id: 'env_01queue',
            key_bound: true,
            key_problem: null,
            state: 'ready',
          },
        ],
      },
    },
    anthropicStatus,
  );
  const prompt = await screen.findByRole('region', { name: 'Anthropic environment' });
  expect(within(prompt).getByText('Ready')).toBeVisible();
  expect(screen.queryByLabelText('Environment key')).toBeNull();
  fireEvent.click(within(prompt).getByRole('button', { name: 'Replace key' }));
  expect(screen.getByLabelText('Environment key')).toBeVisible();
  expect(prompt).toHaveTextContent(
    'Generate a new environment key for env_01queue in the Claude Console, then paste it here.',
  );
  await expectNoAxeViolations(document.body);
});

test('shows archived tool calls on the agent Tools tab with their step links', async () => {
  const path = `/projects/${fixture.project.id}/agents/${fixture.agent.id}/tool-calls`;
  openPage('/p/operations/agents/agent_sample?tab=tools', undefined, {
    ...proxyReads,
    [path]: {
      archived: true,
      archived_at: '2026-11-23',
      items: [
        {
          id: '42',
          server_id: 'warehouse',
          tool: 'search',
          step_run_id: 'step_archive',
          created_at: '2026-10-21T00:00:00Z',
          archived: true,
          archived_at: '2026-11-23',
        },
      ],
    },
  });
  const history = await screen.findByRole('region', { name: 'Archived tool calls' });
  expect(within(history).getByText('Archived on 2026-11-23; read-only.')).toBeVisible();
  expect(within(history).getByRole('link', { name: 'step_archive' })).toHaveAttribute(
    'href',
    '/runner/group_sample/agents/operations/transcripts/step_archive?project=operations',
  );
});

test('replace_key_by_another_admin_gets_its_own_credential', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    const vault = await vaultFixture();
    // Another admin's key for the same environment ID, under the name the earlier flow used.
    vault.taken.add('Claude sandbox environment key');
    const patches: Record<string, unknown>[] = [];
    const ready = {
      ...fixture.selfHostedEnvironment,
      managed_agents_environments: [
        {
          provider_id: 'provider_claude',
          ma_environment_id: 'env_01queue',
          key_bound: true,
          key_problem: null,
          state: 'ready',
        },
      ],
    };
    openPage(
      '/runner' + selfHostedPath,
      undefined,
      { ...selfHostedReads, [selfHostedPath]: ready },
      {
        ...anthropicStatus,
        vault_identity_key: vault.identityKey,
      },
    );
    server.use(
      ...vault.handlers,
      http.patch(`*/v1/runners/:install/proxy/runner/v1${selfHostedPath}`, async ({ request }) => {
        patches.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(ready);
      }),
    );
    const replace = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Replace key' }));
      fireEvent.change(screen.getByLabelText('Environment key'), {
        target: { value: ['replacement', 'key', String(patches.length)].join('-') },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
      await waitFor(() => expect(screen.queryByLabelText('Environment key')).toBeNull());
    };
    vi.setSystemTime(new Date('2026-12-02T10:00:00Z'));
    await replace();
    // A second admin replaces it again for the same environment ID.
    vi.setSystemTime(new Date('2026-12-02T10:05:00Z'));
    await replace();
    expect(patches).toEqual([
      {
        environment_key_credential_id: 'env_key_cred',
        environment_key_ma_environment_id: 'env_01queue',
      },
      {
        environment_key_credential_id: 'env_key_cred_2',
        environment_key_ma_environment_id: 'env_01queue',
      },
    ]);
    expect(vault.bodies.names).toHaveLength(2);
    expect(new Set(vault.bodies.names).size).toBe(2);
    for (const name of vault.bodies.names) expect(name).toContain('env_01queue');
    expect(screen.queryByRole('alert')).toBeNull();
    await expectNoAxeViolations(document.body);
  } finally {
    vi.useRealTimers();
  }
});

test('switching_to_cloud_keeps_a_key_bound_to_its_queue', async () => {
  const bound = {
    ...fixture.selfHostedEnvironment,
    environment_key_credential_id: 'env_key_cred',
    environment_key_ma_environment_id: 'env_01queue',
  };
  let saved: Record<string, unknown> | undefined;
  openPage(
    '/runner' + selfHostedPath,
    undefined,
    { ...selfHostedReads, [selfHostedPath]: bound },
    anthropicStatus,
  );
  server.use(
    http.patch(`*/v1/runners/:install/proxy/runner/v1${selfHostedPath}`, async ({ request }) => {
      saved = (await request.json()) as Record<string, unknown>;
      return HttpResponse.json(bound);
    }),
  );
  fireEvent.change(await screen.findByLabelText('Sandbox'), { target: { value: 'cloud' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save environment' }));
  await waitFor(() => expect(saved).toBeDefined());
  // Agents pinned to an older self-hosted version still use the queue: the binding stays.
  expect(saved).toMatchObject({ sandbox: 'cloud' });
  expect(saved).not.toHaveProperty('environment_key_credential_id');
  expect(saved).not.toHaveProperty('environment_key_ma_environment_id');
  await expectNoAxeViolations(document.body);
});

test('a_bound_key_problem_is_shown_instead_of_a_missing_key', async () => {
  const withProblem = (problem: 'group' | 'inactive') => ({
    ...fixture.selfHostedEnvironment,
    managed_agents_environments: [
      { ...fixture.selfHostedEnvironment.managed_agents_environments[0]!, key_problem: problem },
    ],
  });
  openPage(
    '/runner' + selfHostedPath,
    undefined,
    { ...selfHostedReads, [selfHostedPath]: withProblem('group') },
    anthropicStatus,
  );
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(
    'The key bound to env_01queue is not shared with the Anthropic runner group by name.',
  );
  expect(screen.getByLabelText('Environment key')).toBeVisible();
  await expectNoAxeViolations(document.body);
  cleanup();
  sessionStore.clearCookieSession();
  openPage(
    '/runner' + selfHostedPath,
    undefined,
    { ...selfHostedReads, [selfHostedPath]: withProblem('inactive') },
    anthropicStatus,
  );
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'The key bound to env_01queue is not active.',
  );
  await expectNoAxeViolations(document.body);
});

// One settings root per runner (design §6.7).
const twoRunners = {
  ...fixture.fixtureStatus,
  vault_identity_key: 'vault-identity-fixture',
  groups: [
    { id: fixture.group, name: 'Primary', kind: 'native', projects: [fixture.project.id] },
    { id: 'group_claude', name: 'Claude', kind: 'anthropic', projects: [fixture.project.id] },
  ],
  runners: [
    { ...fixture.fixtureStatus.runners[0]!, running: 3, capacity: 12 },
    {
      id: 'runner_claude',
      group_id: 'group_claude',
      kind: 'anthropic',
      name: 'Claude',
      status: 'ready',
      running: 1,
      capacity: 20,
      version: '0.2.0',
    },
  ],
};
const googleProvider = {
  id: 'provider_google',
  name: 'Claude on Google Cloud',
  type: 'anthropic-google-cloud',
  models: [],
};
const twoRunnerReads = {
  ...proxyReads,
  '/providers': { items: [fixture.provider, googleProvider] },
};

test.each([
  { group: fixture.group, nativeStatus: 'open', count: 1 },
  { group: 'group_claude', nativeStatus: 'open', count: 2 },
  { group: fixture.group, nativeStatus: 'approved', count: 0 },
])(
  'overview for $group with $nativeStatus native proposal shows $count pending',
  async ({ group, nativeStatus, count }) => {
    const claudeProposal = {
      kind: 'agent.change',
      status: 'open',
      diff: { project_id: fixture.project.id, group_id: 'group_claude' },
    };
    openPage(
      `/runner/${group}/overview`,
      undefined,
      {
        ...twoRunnerReads,
        '/proposals': {
          items: [
            {
              id: 'native_change',
              kind: 'agent.change',
              status: nativeStatus,
              target_id: fixture.agent.id,
              diff: { project_id: fixture.project.id },
            },
            { ...claudeProposal, id: 'claude_change_one' },
            { ...claudeProposal, id: 'claude_change_two' },
          ],
        },
      },
      twoRunners,
    );
    if (count > 0) {
      const review = await screen.findByRole('link', {
        name: `Review ${count} pending ${count === 1 ? 'proposal' : 'proposals'}`,
      });
      expect(review).toHaveAttribute('href', `/runner/${group}/proposals`);
    } else {
      await screen.findByRole('heading', { name: 'Overview' });
      expect(screen.queryByRole('navigation', { name: 'Runners' })).toBeNull();
      expect(screen.queryByRole('heading', { name: 'Pending review' })).toBeNull();
    }
  },
);

test('runner switcher shows the current runner and opens the selected runner overview', async () => {
  openPage(
    '/runner/group_claude/overview',
    ['runner:read', 'runner:admin', 'executions:read'],
    twoRunnerReads,
    twoRunners,
  );
  const nav = await screen.findByRole('navigation', { name: 'Runner pages' });
  const claude = nav;
  const switcher = screen.getByRole('combobox', { name: 'Switch runner' });
  expect(switcher).toHaveValue('group_claude');
  expect(within(switcher).getByRole('option', { name: 'Runbook Runner' })).toHaveValue(
    fixture.group,
  );
  for (const [page, label] of [
    ['overview', 'Overview'],
    ['costs', 'Costs'],
    ['agents', 'Agents'],
    ['proposals', 'Proposals'],
    ['connections', 'Connections'],
    ['credentials', 'Credentials'],
    ['models', 'Models'],
    ['environments', 'Environments'],
    ['budgets', 'Budgets'],
    ['policy', 'Policy'],
    ['audit', 'Audit'],
  ] as const) {
    expect(within(claude).getByRole('link', { name: label })).toHaveAttribute(
      'href',
      `/runner/group_claude/${page}?project=operations`,
    );
  }
  expect(within(nav).getAllByRole('link')).toHaveLength(12);
  expect(within(claude).getByRole('link', { name: 'Overview' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  // The page is titled by its runner and shows that runner's own status.
  await within(switcher).findByRole('option', { name: 'Anthropic (Google Cloud)' });
  expect(await screen.findByText('1 of 20')).toBeVisible();
  expect(screen.queryByText('3 of 12')).toBeNull();
  await expectNoAxeViolations(document.body);

  fireEvent.click(within(claude).getByRole('link', { name: 'Vaults' }));
  expect(await screen.findByRole('heading', { name: 'Vaults' })).toBeVisible();
  await expectNoAxeViolations(document.body);

  fireEvent.change(switcher, { target: { value: fixture.group } });
  await waitFor(() => expect(switcher).toHaveValue(fixture.group));
  const native = nav;
  expect(within(native).getByRole('link', { name: 'Overview' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  expect(within(native).queryByRole('link', { name: 'Vaults' })).toBeNull();
  expect(within(switcher).getByRole('option', { name: 'Anthropic (Google Cloud)' })).toHaveValue(
    'group_claude',
  );
  await expectNoAxeViolations(document.body);
});

test.each([
  ['Google Cloud', 'group_claude', googleProvider, 'gke', 'Claude on Google Cloud'],
  ['Claude API', 'group_claude', claudeProvider, 'gke', 'Claude API'],
  ['native GKE', fixture.group, googleProvider, 'gke', 'GKE'],
  ['native Docker', fixture.group, googleProvider, 'docker', 'Docker'],
] as const)(
  'runner health shows the platform for %s',
  async (_, group, provider, backend, label) => {
    openPage(
      `/runner/${group}/overview`,
      undefined,
      {
        ...proxyReads,
        '/providers': { items: [fixture.provider, provider] },
        '/groups': {
          items: [
            { group_id: 'group_claude', sandbox: { backend: 'managed-agents' } },
            { group_id: fixture.group, sandbox: { backend } },
          ],
        },
      },
      twoRunners,
    );
    const heading = await screen.findByRole('heading', { name: 'Runner health' });
    expect(await within(heading.closest('section')!).findByText(`v0.1.1 · ${label}`)).toBeVisible();
    await expectNoAxeViolations(document.body);
  },
);

test.each([
  ['standard', 'No gVisor', ['Sandboxes share the kernel of their node.']],
  ['gvisor', 'gVisor', undefined],
] as const)('runner overview shows %s isolation', async (isolation, label, warnings) => {
  const { runners } = fixture.fixtureStatus;
  openPage('/runner/overview', undefined, proxyReads, {
    ...fixture.fixtureStatus,
    runners: runners.map((runner) => ({ ...runner, sandbox_isolation: isolation })),
    ...(warnings && { warnings: [...warnings] }),
  });
  const heading = await screen.findByRole('heading', { name: 'Runner health' });
  expect(
    await within(heading.closest('section')!).findByText(new RegExp(` · ${label}$`)),
  ).toBeVisible();
  if (warnings) {
    const attention = screen.getByRole('heading', { name: 'Needs attention' });
    expect(within(attention.closest('section')!).getByText(warnings[0])).toBeVisible();
  } else expect(screen.queryByText(/share the kernel/)).toBeNull();
  await expectNoAxeViolations(document.body);
});

test.each([true, false])(
  'allowed projects uses the runner display name (all projects: %s)',
  async (allProjects) => {
    openPage('/runner/group_claude/overview', undefined, twoRunnerReads, {
      ...twoRunners,
      groups: twoRunners.groups.map((group) => ({ ...group, all_projects: allProjects })),
    });
    const heading = await screen.findByRole('heading', { name: 'Allowed projects' });
    const section = within(heading.closest('section')!);
    if (allProjects) {
      expect(
        await section.findByText(/^Anthropic \(Google Cloud\) is available to all projects\./),
      ).toBeVisible();
    } else {
      expect(await section.findByRole('group', { name: 'Anthropic (Google Cloud)' })).toBeVisible();
    }
    await expectNoAxeViolations(document.body);
  },
);

test('single_runner_renders_one_root', async () => {
  const router = openPage('/runner/overview');
  const nav = await screen.findByRole('navigation', { name: 'Runner pages' });
  expect(
    within(screen.getByRole('combobox', { name: 'Switch runner' })).getAllByRole('option'),
  ).toHaveLength(1);
  const root = nav;
  expect(within(root).getByRole('link', { name: 'Credentials' })).toHaveAttribute(
    'href',
    `/runner/${fixture.group}/credentials?project=operations`,
  );
  expect(within(root).queryByRole('link', { name: 'Vaults' })).toBeNull();
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(`/runner/${fixture.group}/overview`),
  );
  expect(await screen.findByRole('heading', { name: 'Setup checklist' })).toBeVisible();
  await expectNoAxeViolations(document.body);
});

test('shared_credential_shows_badge_under_both', async () => {
  const credential = (id: string, name: string, groups: unknown) => ({
    ...fixture.credentialRow,
    id,
    name,
    groups,
  });
  const reads = {
    ...twoRunnerReads,
    '/credentials': {
      items: [
        credential('both', 'Shared warehouse key', [fixture.group, 'group_claude']),
        credential('all', 'Every native group key', 'all'),
        credential('claude', 'Claude-only key', ['group_claude']),
      ],
    },
  };
  openPage(`/runner/${fixture.group}/credentials`, undefined, reads, twoRunners);
  let table = await screen.findByRole('table', { name: 'Credentials' });
  let shared = within(table).getByRole('button', { name: 'Shared warehouse key' }).closest('tr')!;
  expect(within(shared).getByText('Shared with Anthropic (Google Cloud)')).toBeVisible();
  expect(within(table).getByRole('button', { name: 'Every native group key' })).toBeVisible();
  expect(within(table).queryByRole('button', { name: 'Claude-only key' })).toBeNull();
  await expectNoAxeViolations(document.body);

  cleanup();
  openPage('/runner/group_claude/credentials', undefined, reads, twoRunners);
  table = await screen.findByRole('table', { name: 'Credentials' });
  shared = within(table).getByRole('button', { name: 'Shared warehouse key' }).closest('tr')!;
  expect(within(shared).getByText('Shared with Runbook Runner')).toBeVisible();
  expect(within(table).getByRole('button', { name: 'Claude-only key' })).toBeVisible();
  // "All groups" never reaches the Anthropic runner (design §5.3).
  expect(within(table).queryByRole('button', { name: 'Every native group key' })).toBeNull();
  await expectNoAxeViolations(document.body);
});

test('creating_under_a_runner_scopes_to_its_group', async () => {
  const posted: Record<string, unknown>[] = [];
  openPage('/runner/group_claude/credentials', undefined, twoRunnerReads, twoRunners);
  server.use(
    http.post('*/v1/runners/:install/proxy/runner/v1/credentials', async ({ request }) => {
      posted.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json(
        { error: { code: 'fixture.stop', message: 'Stopped by the test' } },
        { status: 409 },
      );
    }),
  );
  const create = async (alsoNative: boolean) => {
    fireEvent.click(await screen.findByRole('button', { name: 'Add credential' }));
    fireEvent.change(screen.getByLabelText('Credential type'), {
      target: { value: 'mcp-bearer' },
    });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Claude MCP token' } });
    fireEvent.change(screen.getByLabelText('MCP server URL'), {
      target: { value: 'https://mcp.example.com/mcp' },
    });
    fireEvent.change(screen.getByLabelText('Token', { selector: 'input[type="password"]' }), {
      target: { value: 'fixture-token-value-1234567890' },
    });
    const also = screen.getByRole('checkbox', { name: 'Also allow Runbook Runner' });
    expect(also).not.toBeChecked();
    if (alsoNative) fireEvent.click(also);
    await expectNoAxeViolations(document.body);
    fireEvent.submit(screen.getByRole('button', { name: 'Save credential' }).closest('form')!);
    await waitFor(() => expect(posted).toHaveLength(alsoNative ? 2 : 1));
  };
  await create(false);
  expect(posted[0]).toMatchObject({ groups: ['group_claude'] });
  cleanup();
  openPage('/runner/group_claude/credentials', undefined, twoRunnerReads, twoRunners);
  await create(true);
  expect(posted[1]).toMatchObject({ groups: ['group_claude', fixture.group] });

  // An agent created under a runner defaults to that runner's group.
  cleanup();
  openPage(
    `/runner/group_claude/agents/${fixture.project.slug}`,
    undefined,
    twoRunnerReads,
    twoRunners,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'New agent' }));
  expect(await screen.findByLabelText('Runner group')).toHaveValue('group_claude');
  await expectNoAxeViolations(document.body);
});

test('old_runner_routes_redirect', async () => {
  let router = openPage('/runner/models', undefined, twoRunnerReads, twoRunners);
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(`/runner/${fixture.group}/models`),
  );
  cleanup();
  router = openPage(
    '/runner/connections/warehouse?tab=tools',
    undefined,
    twoRunnerReads,
    twoRunners,
  );
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(`/runner/${fixture.group}/connections/warehouse`),
  );
  expect(router.state.location.search).toEqual({ tab: 'tools', project: fixture.project.slug });
  expect(await screen.findByRole('table', { name: 'Pinned tools' })).toBeVisible();
  cleanup();
  router = openPage('/runner', undefined, twoRunnerReads, twoRunners);
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(`/runner/${fixture.group}/overview`),
  );
  cleanup();
  // An unknown runner key falls back to the first runner, on the same page.
  router = openPage('/runner/group_gone/policy', undefined, twoRunnerReads, twoRunners);
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(`/runner/${fixture.group}/policy`),
  );
});

// Connection presets are configuration, not code (design §6.8).
test('install_presets_appear_and_apply_oauth_parameters', async () => {
  const posted: Record<string, unknown>[] = [];
  openPage(
    '/runner/connections/new',
    undefined,
    {
      ...proxyReads,
      '/presets': {
        items: [
          {
            name: 'Internal data',
            url: 'https://mcp.example.com/mcp',
            auth: 'oauth',
            description: 'Company data tools',
            oauth: {
              scopes: ['openid', 'email'],
              extra_parameters: { access_type: 'offline', prompt: 'consent' },
            },
            default_label: 'read',
          },
        ],
      },
    },
    { ...fixture.fixtureStatus, vault_identity_key: 'vault-identity-fixture' },
  );
  server.use(
    http.post('*/v1/runners/:install/proxy/runner/v1/credentials', async ({ request }) => {
      posted.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json(
        { error: { code: 'fixture.stop', message: 'Stopped by the test' } },
        { status: 409 },
      );
    }),
  );
  const internal = await screen.findByRole('radio', { name: /Internal data/ });
  // After the public presets, before Custom.
  const names = screen.getAllByRole('radio').map((radio) => radio.closest('label')!.textContent);
  expect(names.findIndex((name) => name?.includes('Internal data'))).toBeGreaterThan(
    names.findIndex((name) => name?.includes('Linear')),
  );
  expect(names.at(-1)).toContain('Custom');
  expect(screen.getByText('Company data tools')).toBeVisible();
  fireEvent.click(internal);
  expect(screen.getByText('Destination https://mcp.example.com/mcp')).toBeVisible();
  expect(screen.getByLabelText('Sign-in method')).toHaveValue('oauth');
  await expectNoAxeViolations(document.body);
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  expect(await screen.findByLabelText('Credential classification')).toHaveValue('read');
  fireEvent.click(screen.getByRole('button', { name: 'Continue to discovery' }));
  await waitFor(() => expect(posted).toHaveLength(1));
  expect(posted[0]).toMatchObject({
    type: 'mcp-oauth',
    name: 'Internal data',
    label: 'read',
    config: {
      url: 'https://mcp.example.com/mcp',
      scopes: ['openid', 'email'],
      extra_parameters: { access_type: 'offline', prompt: 'consent' },
    },
  });
});

test('no_internal_preset', async () => {
  // The company's own MCP server isn't a built-in preset (design §6.8). Built from parts: no internal names in sources.
  const company = new RegExp(['ang', 'ler'].join(''), 'i');
  openPage('/runner/connections/new');
  await screen.findByRole('radio', { name: /Notion/ });
  for (const name of [/Notion/, /Meta Ads/, /GitHub/, /Linear/, /Custom/]) {
    expect(screen.getByRole('radio', { name })).toBeInTheDocument();
  }
  expect(screen.queryByRole('radio', { name: company })).toBeNull();
  expect(document.body.textContent).not.toMatch(company);
  await expectNoAxeViolations(document.body);
});

test('ignores archived agents, disallowed projects and agents from the other runner', async () => {
  openPage(
    `/runner/${fixture.group}/overview`,
    undefined,
    {
      ...twoRunnerReads,
      '/setup-progress': {
        items: [
          { ...setupRow, archived: true, has_tool: true },
          { ...secondAgent, execution_id: 'exe_disallowed' },
          { ...setupRow, group_id: 'group_claude', has_tool: true, execution_id: 'exe_claude' },
        ],
      },
    },
    twoRunners,
  );
  server.use(
    http.get('*/v1/orgs/:org/projects', () =>
      HttpResponse.json({ items: [fixture.fixtureProject, secondProject] }),
    ),
  );
  for (const name of [
    'A first agent exists',
    'An agent can use a shared tool',
    'A first step ran',
  ]) {
    expect((await screen.findByRole('link', { name })).closest('li')).toHaveTextContent('To do');
  }
});

test('the Anthropic checklist counts its successful step in a project shared with a native runner', async () => {
  openPage(
    '/runner/group_claude/overview',
    undefined,
    {
      ...twoRunnerReads,
      '/setup-progress': {
        items: [
          { ...setupRow, has_tool: true, execution_id: 'exe_native' },
          {
            ...setupRow,
            group_id: 'group_claude',
            agent_id: 'agent_claude',
            has_tool: true,
            execution_id: 'exe_claude',
          },
        ],
      },
    },
    twoRunners,
  );
  fireEvent.click(await screen.findByText('Runner diagnostics'));
  await screen.findByText('6 of 6 complete');
  expect(screen.getByRole('link', { name: 'A first step ran' })).toHaveAttribute(
    'href',
    '/x/exe_claude',
  );
});

test('runner_pages_show_their_runner_and_org_wide_settings', async () => {
  const reads = {
    ...twoRunnerReads,
    '/budgets': {
      time_zone: 'UTC',
      items: [
        fixture.budgetRows[0]!,
        fixture.budgetRows[3]!,
        { ...fixture.budgetRows[3]!, scope: 'group', id: fixture.group, name: 'Primary' },
        { ...fixture.budgetRows[3]!, scope: 'group', id: 'group_claude', name: 'Claude' },
      ],
    },
    '/usage': { items: [{ kind: 'model', resource_id: 'group_claude', cost_usd: '12.34' }] },
    '/groups': {
      items: [
        { group_id: fixture.group, name: 'Primary' },
        { group_id: 'group_claude', name: 'Claude' },
      ],
    },
    '/audit': {
      chain: { ok: true },
      items: [
        { ...fixture.audit.items[0]!, seq: '3', action: 'native.changed', group_id: fixture.group },
        {
          ...fixture.audit.items[0]!,
          seq: '2',
          action: 'claude.changed',
          group_id: 'group_claude',
        },
        { ...fixture.audit.items[1]!, seq: '1', action: 'org.changed' },
      ],
    },
  };
  // Models: providers and profiles of the runner's kind.
  openPage(`/runner/${fixture.group}/models`, undefined, reads, twoRunners);
  expect(await screen.findByRole('heading', { name: fixture.provider.name })).toBeVisible();
  expect(screen.queryByRole('heading', { name: googleProvider.name })).toBeNull();
  cleanup();
  openPage('/runner/group_claude/models', undefined, reads, twoRunners);
  expect(await screen.findByRole('heading', { name: googleProvider.name })).toBeVisible();
  expect(screen.queryByRole('heading', { name: fixture.provider.name })).toBeNull();
  await expectNoAxeViolations(document.body);
  cleanup();

  // Environments: the sandbox choice only under the Anthropic runner.
  openPage(
    `/runner/group_claude/environments/${fixture.environment.id}`,
    undefined,
    reads,
    twoRunners,
  );
  expect(await screen.findByLabelText('Sandbox')).toBeVisible();
  cleanup();
  openPage(
    `/runner/${fixture.group}/environments/${fixture.environment.id}`,
    undefined,
    reads,
    twoRunners,
  );
  expect(await screen.findByRole('heading', { name: 'Environment budgets' })).toBeVisible();
  expect(screen.queryByLabelText('Sandbox')).toBeNull();
  await expectNoAxeViolations(document.body);
  cleanup();

  // Budgets: this runner's group, and the org cap labeled as applying to all runners.
  openPage('/runner/group_claude/budgets', undefined, reads, twoRunners);
  const budgets = await screen.findByRole('table', { name: 'Shared budgets' });
  const runnerOnly = screen.getByRole('table', { name: 'Runner-only budgets' });
  const orgRow = within(budgets).getByRole('link', { name: 'Organization' }).closest('tr')!;
  expect(within(orgRow).getByText('Organization-wide (all runners)')).toBeVisible();
  expect(await within(orgRow).findByText('This runner $12.34')).toBeVisible();
  expect(within(budgets).getByText('Project (all runners)')).toBeVisible();
  expect(
    within(runnerOnly).getByRole('link', { name: 'Anthropic (Google Cloud)' }),
  ).toHaveAttribute('href', '/runner/group_claude/policy#group-group_claude');
  expect(within(runnerOnly).queryByRole('link', { name: 'Runbook Runner' })).toBeNull();
  await expectNoAxeViolations(document.body);
  cleanup();

  // Policy: org-wide sections say so; Anthropic settings only under Anthropic.
  openPage(`/runner/${fixture.group}/policy`, undefined, reads, twoRunners);
  const orgBudgets = await screen.findByRole('heading', { name: 'Organization budgets' });
  expect(orgBudgets.closest('section')?.parentElement?.closest('section')).toHaveTextContent(
    'All runners',
  );
  expect(screen.queryByRole('heading', { name: 'Agent access' })).toBeNull();
  expect(await screen.findByRole('heading', { name: 'Runbook Runner budgets' })).toBeVisible();
  expect(screen.queryByRole('heading', { name: 'Anthropic (Google Cloud) budgets' })).toBeNull();
  await expectNoAxeViolations(document.body);
  cleanup();
  openPage('/runner/group_claude/policy', undefined, reads, twoRunners);
  expect(await screen.findByRole('heading', { name: 'Agent access' })).toBeVisible();
  expect(
    await screen.findByRole('heading', { name: 'Anthropic (Google Cloud) budgets' }),
  ).toBeVisible();
  await expectNoAxeViolations(document.body);
  cleanup();

  // Audit: events for this runner and org-wide ones.
  openPage('/runner/group_claude/audit', undefined, reads, twoRunners);
  const audit = await screen.findByRole('table', { name: 'Runner audit' });
  expect(within(audit).getByText('Claude changed')).toBeVisible();
  expect(within(audit).getByText('Org changed')).toBeVisible();
  expect(within(audit).queryByText('Native changed')).toBeNull();
  await expectNoAxeViolations(document.body);
});

// The side nav lists each configured runner (addendum to design §6.7).
const runnersNav = () => screen.findByRole('navigation', { name: 'Runners' });

test('side_nav_shows_configured_runners_with_status_dots', async () => {
  const status = {
    ...twoRunners,
    runners: [twoRunners.runners[0]!, { ...twoRunners.runners[1]!, status: 'offline' }],
  };
  openPage('/tasks', undefined, twoRunnerReads, status);
  const nav = await runnersNav();
  expect(screen.getByRole('heading', { name: 'Runners' })).toBeVisible();
  const native = within(nav).getByRole('link', { name: /Runbook Runner/ });
  await waitFor(() =>
    expect(native).toHaveAttribute('href', `/runner/${fixture.group}/overview?project=operations`),
  );
  expect(within(native).getByRole('img', { name: 'Online' })).toHaveClass('bg-status-succeeded-fg');
  expect(native).toHaveAccessibleName(/Runbook Runner.*Online|Online.*Runbook Runner/);
  const claude = await within(nav).findByRole('link', { name: /Anthropic \(Google Cloud\)/ });
  expect(claude).toHaveAttribute('href', '/runner/group_claude/overview?project=operations');
  expect(within(claude).getByRole('img', { name: 'Offline' })).toHaveClass('border-fg-muted');
  expect(claude).toHaveAccessibleName(
    /Anthropic \(Google Cloud\).*Offline|Offline.*Anthropic \(Google Cloud\)/,
  );
  expect(screen.queryByRole('link', { name: 'Set up a runner' })).toBeNull();
  await expectNoAxeViolations(document.body);
});

test('unconfigured_runner_is_hidden', async () => {
  openPage('/tasks', undefined, twoRunnerReads, {
    ...twoRunners,
    runners: [twoRunners.runners[0]!],
  });
  const nav = await runnersNav();
  expect(within(nav).getByRole('link', { name: /Runbook Runner/ })).toBeVisible();
  expect(within(nav).queryByRole('link', { name: /Anthropic/ })).toBeNull();
});

test('no_runners_shows_setup_link_only', async () => {
  openPage('/tasks', undefined, twoRunnerReads, { ...twoRunners, runners: [] });
  const setup = await screen.findByRole('link', { name: /Set up a runner/ });
  expect(setup).toHaveAttribute('href', 'https://docs.therunbook.app/runner/setup/');
  expect(setup).toHaveAttribute('target', '_blank');
  expect(screen.queryByRole('heading', { name: 'Runners' })).toBeNull();
  expect(screen.queryByRole('navigation', { name: 'Runners' })).toBeNull();
  await expectNoAxeViolations(document.body);
});

test('runner entries show running counts in nontruncating badges', async () => {
  openPage('/tasks', undefined, twoRunnerReads, twoRunners);
  const nav = await runnersNav();
  for (const [name, count] of [
    [/Runbook Runner/, '3 running'],
    [/Anthropic/, '1 running'],
  ] as const) {
    const link = within(nav).getByRole('link', { name });
    const badge = await within(link).findByText(count);
    expect(badge).toHaveClass('rounded-full', 'whitespace-nowrap', 'shrink-0');
    expect(badge.closest('.truncate')).toBeNull();
  }
  await expectNoAxeViolations(document.body);
});

test('runner_entry_shows_pending_proposals', async () => {
  const agentProposal = (id: string, agent: string, status = 'open') => ({
    id,
    kind: 'agent.change',
    status,
    target_id: agent,
    reason: 'More tools',
    diff: { project_id: fixture.project.id, name: 'warehouse-checker' },
  });
  openPage(
    '/tasks',
    undefined,
    {
      ...twoRunnerReads,
      '/proposals': {
        items: [
          agentProposal('p1', fixture.agent.id),
          agentProposal('p2', fixture.agent.id, 'approved'),
          {
            ...agentProposal('p3', ''),
            target_id: null,
            diff: { project_id: fixture.project.id, group_id: fixture.group },
          },
        ],
      },
    },
    twoRunners,
  );
  const nav = await runnersNav();
  const native = within(nav).getByRole('link', { name: /Runbook Runner/ });
  const badge = await within(native).findByText('2 proposals');
  expect(badge.closest('.rounded-full')).toHaveClass('whitespace-nowrap', 'shrink-0');
  expect(badge.closest('.truncate')).toBeNull();
  expect(native).toHaveAccessibleName(/2 pending proposals/);
  expect(within(nav).getByRole('link', { name: /Anthropic/ })).not.toHaveAccessibleName(/pending/);
  await expectNoAxeViolations(document.body);
});

test('zero_counts_hidden', async () => {
  openPage(
    '/tasks',
    undefined,
    { ...twoRunnerReads, '/proposals': { items: [] } },
    {
      ...twoRunners,
      runners: [twoRunners.runners[0]!, { ...twoRunners.runners[1]!, running: 0 }],
    },
  );
  const nav = await runnersNav();
  const claude = await within(nav).findByRole('link', { name: /Anthropic/ });
  expect(claude).not.toHaveTextContent(/running|pending/);
});

// Links to the Claude Console from the Anthropic runner's pages.
test('anthropic_overview_links_to_console_for_claude_api', async () => {
  openPage(
    '/runner/group_claude/overview',
    undefined,
    {
      ...proxyReads,
      '/providers': { items: [fixture.provider, { ...claudeProvider, models: [] }] },
    },
    twoRunners,
  );
  const link = await screen.findByRole('link', { name: /Open Claude Console/ });
  expect(link).toHaveAttribute('href', 'https://platform.claude.com/');
  expect(link).toHaveAttribute('target', '_blank');
  await expectNoAxeViolations(document.body);
  cleanup();
  // Not on the native runner's overview.
  openPage(
    `/runner/${fixture.group}/overview`,
    undefined,
    {
      ...proxyReads,
      '/providers': { items: [fixture.provider, { ...claudeProvider, models: [] }] },
    },
    twoRunners,
  );
  expect(await screen.findByRole('heading', { name: 'Setup checklist' })).toBeVisible();
  expect(screen.queryByRole('link', { name: /Claude Console/ })).toBeNull();
});

test('google_cloud_links_to_google_console_claude_page', async () => {
  openPage(
    '/runner/group_claude/overview',
    undefined,
    {
      ...proxyReads,
      '/providers': { items: [{ ...googleProvider, project_id: 'claude-fixture' }] },
    },
    twoRunners,
  );
  const link = await screen.findByRole('link', { name: /Open Google Cloud console/ });
  expect(link.getAttribute('href')).toBe(
    'https://console.cloud.google.com/home/dashboard?project=claude-fixture',
  );
  expect(link).toHaveAttribute('target', '_blank');
  expect(link.getAttribute('title')).toMatch(/roles\/claude\.admin/);
  expect(screen.getByText(/Only roles\/claude\.admin can open the Claude Console/)).toBeVisible();
  await expectNoAxeViolations(document.body);
});

test('proposals_page_shows_its_runner_agents', async () => {
  const reads = {
    ...twoRunnerReads,
    '/proposals': {
      items: [
        ...fixture.proposals,
        {
          id: 'claude_agent',
          kind: 'agent.change',
          status: 'open',
          target_id: null,
          reason: 'A Claude agent for reports',
          diff: { project_id: fixture.project.id, group_id: 'group_claude', name: 'reporter' },
        },
      ],
    },
  };
  openPage(`/runner/${fixture.group}/proposals`, undefined, reads, twoRunners);
  expect(await screen.findByRole('button', { name: 'All projects', pressed: true })).toBeVisible();
  expect(await screen.findByText('Change runner catalog', { exact: true })).toBeVisible();
  expect(screen.queryByText('A Claude agent for reports')).toBeNull();
  cleanup();
  openPage('/runner/group_claude/proposals', undefined, reads, twoRunners);
  fireEvent.click(await screen.findByText('Review create agent'));
  expect(await screen.findByText('A Claude agent for reports')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Operations' }));
  expect(screen.queryByText('Change runner catalog', { exact: true })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '1 open proposal in other projects' }));
  expect(screen.getByText('Change runner catalog', { exact: true })).toBeVisible();
  await expectNoAxeViolations(document.body);
});

// Review round 1.
const stopCredentialPosts = (posted: Record<string, unknown>[]) =>
  server.use(
    http.post('*/v1/runners/:install/proxy/runner/v1/credentials', async ({ request }) => {
      posted.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json(
        { error: { code: 'fixture.stop', message: 'Stopped by the test' } },
        { status: 409 },
      );
    }),
  );

test('items_no_runner_uses_show_under_the_first_runner', async () => {
  const credential = (id: string, name: string, groups: unknown) => ({
    ...fixture.credentialRow,
    id,
    name,
    groups,
  });
  const reads = {
    ...twoRunnerReads,
    '/credentials': {
      items: [
        credential('none', 'Unbound key', []),
        credential('gone', 'Deleted group key', ['group_deleted']),
        credential('claude', 'Claude-only key', ['group_claude']),
      ],
    },
    '/mcp-servers': {
      items: [
        {
          ...fixture.existingConnections[1]!,
          id: 'orphan',
          name: 'Orphan MCP',
          credential_id: 'gone',
        },
      ],
    },
    [`/projects/${fixture.project.id}/agents`]: {
      items: [{ ...fixture.agent, id: 'stray', name: 'stray-agent', group_id: 'group_deleted' }],
    },
  };
  openPage(`/runner/${fixture.group}/credentials`, undefined, reads, twoRunners);
  const table = await screen.findByRole('table', { name: 'Credentials' });
  for (const name of ['Unbound key', 'Deleted group key']) {
    const row = within(table).getByRole('button', { name }).closest('tr')!;
    expect(within(row).getByText('Not used by any runner')).toBeVisible();
  }
  expect(within(table).queryByRole('button', { name: 'Claude-only key' })).toBeNull();
  await expectNoAxeViolations(document.body);
  cleanup();
  openPage('/runner/group_claude/credentials', undefined, reads, twoRunners);
  const claude = await screen.findByRole('table', { name: 'Credentials' });
  expect(within(claude).getByRole('button', { name: 'Claude-only key' })).toBeVisible();
  expect(within(claude).queryByRole('button', { name: 'Unbound key' })).toBeNull();
  expect(within(claude).queryByRole('button', { name: 'Deleted group key' })).toBeNull();
  cleanup();

  openPage(`/runner/${fixture.group}/connections`, undefined, reads, twoRunners);
  const card = await screen.findByRole('link', { name: /Orphan MCP/ });
  expect(within(card.closest('tr')!).getByText('Not used by any runner')).toBeVisible();
  cleanup();
  openPage('/runner/group_claude/connections', undefined, reads, twoRunners);
  await screen.findByRole('link', { name: /Claude-only key/ });
  expect(screen.queryByRole('link', { name: /Unbound key/ })).toBeNull();
  expect(screen.queryByRole('link', { name: /Orphan MCP/ })).toBeNull();
  cleanup();

  openPage(`/runner/${fixture.group}/agents`, undefined, reads, twoRunners);
  const agents = await screen.findByRole('table', { name: 'Project agents' });
  const stray = within(agents).getByRole('link', { name: 'stray-agent' }).closest('tr')!;
  expect(within(stray).getByText('Not used by any runner')).toBeVisible();
  await expectNoAxeViolations(document.body);
  cleanup();
  openPage(`/runner/${fixture.group}/agents/${fixture.project.slug}`, undefined, reads, twoRunners);
  const project = await screen.findByRole('table', { name: 'Project agents' });
  expect(await within(project).findByText('Not used by any runner')).toBeVisible();
  cleanup();
  openPage('/runner/group_claude/agents', undefined, reads, twoRunners);
  await screen.findByRole('button', { name: /Project: Operations/ });
  expect(screen.queryByRole('link', { name: 'stray-agent' })).toBeNull();
});

test('side_nav_proposal_count_matches_the_proposals_page', async () => {
  const reads = {
    ...twoRunnerReads,
    '/proposals': {
      items: [
        ...fixture.proposals,
        {
          id: 'credential_change',
          kind: 'credential.change',
          status: 'open',
          target_id: 'warehouse_key',
          reason: 'Rotate',
          diff: {},
        },
        {
          id: 'claude_agent',
          kind: 'agent.change',
          status: 'open',
          target_id: null,
          reason: 'A Claude agent',
          diff: { project_id: fixture.project.id, group_id: 'group_claude', name: 'reporter' },
        },
      ],
    },
  };
  openPage('/tasks', undefined, reads, twoRunners);
  const nav = await runnersNav();
  const claude = within(nav).getByRole('link', { name: /Anthropic/ });
  await waitFor(() => expect(claude).toHaveAccessibleName(/3 pending proposals/));
  expect(within(nav).getByRole('link', { name: /Runbook Runner/ })).toHaveAccessibleName(
    /2 pending proposals/,
  );
  fireEvent.click(claude);
  const pages = await screen.findByRole('navigation', { name: 'Runner pages' });
  fireEvent.click(within(pages).getByRole('link', { name: 'Proposals' }));
  expect(await screen.findByRole('button', { name: 'All projects', pressed: true })).toBeVisible();
  const table = await screen.findByRole('table', { name: 'Proposals' });
  expect(within(table).getAllByRole('row')).toHaveLength(4);
  await expectNoAxeViolations(document.body);
});

test('side_nav_waits_for_runner_status', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  openPage('/tasks', undefined, twoRunnerReads, twoRunners);
  server.use(
    http.get('*/v1/orgs/:org/runner', async () => {
      await gate;
      return HttpResponse.json({ ...twoRunners, runners: [] });
    }),
  );
  await screen.findByRole('navigation', { name: 'Primary' });
  expect(screen.queryByRole('link', { name: /Set up a runner/ })).toBeNull();
  release();
  expect(await screen.findByRole('link', { name: /Set up a runner/ })).toBeVisible();
  cleanup();
  openPage('/tasks', undefined, twoRunnerReads, twoRunners);
  server.use(
    http.get('*/v1/orgs/:org/runner', () =>
      HttpResponse.json({ error: { code: 'internal', message: 'down' } }, { status: 500 }),
    ),
  );
  await screen.findByRole('navigation', { name: 'Primary' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole('link', { name: /Set up a runner/ })).toBeNull();
  expect(screen.queryByRole('navigation', { name: 'Runners' })).toBeNull();
});

test('anthropic_title_waits_for_providers', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  openPage('/runner/group_claude/overview', undefined, twoRunnerReads, twoRunners);
  server.use(
    http.get('*/v1/runners/:install/proxy/runner/v1/providers', async () => {
      await gate;
      return HttpResponse.json({ items: [googleProvider] });
    }),
  );
  const switcher = await screen.findByRole('combobox', { name: 'Switch runner' });
  expect(within(switcher).getByRole('option', { name: /^Anthropic$/ })).toBeInTheDocument();
  expect(within(switcher).queryByRole('option', { name: 'Anthropic (Claude API)' })).toBeNull();
  release();
  expect(
    await within(switcher).findByRole('option', { name: 'Anthropic (Google Cloud)' }),
  ).toBeVisible();
});

test('preset_oauth_settings_skip_a_changed_url', async () => {
  const posted: Record<string, unknown>[] = [];
  openPage(
    '/runner/connections/new',
    undefined,
    {
      ...proxyReads,
      '/presets': {
        items: [
          {
            name: 'Internal data',
            url: 'https://mcp.example.com/mcp',
            auth: 'oauth',
            oauth: { scopes: ['openid'], extra_parameters: { prompt: 'consent' } },
          },
        ],
      },
    },
    { ...fixture.fixtureStatus, vault_identity_key: 'vault-identity-fixture' },
  );
  stopCredentialPosts(posted);
  fireEvent.click(await screen.findByRole('radio', { name: /Internal data/ }));
  fireEvent.change(screen.getByLabelText('MCP server URL'), {
    target: { value: 'https://elsewhere.example.com/mcp' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Continue to discovery' }));
  await waitFor(() => expect(posted).toHaveLength(1));
  const config = posted[0]!.config as Record<string, unknown>;
  expect(config.url).toBe('https://elsewhere.example.com/mcp');
  expect(config).not.toHaveProperty('scopes');
  expect(config).not.toHaveProperty('extra_parameters');
});

test('cross_runner_agent_redirect_keeps_the_connection', async () => {
  const router = openPage(
    `/runner/${fixture.group}/agents/${fixture.project.slug}/${fixture.agent.id}?tab=configuration&connection=warehouse#agent-tools`,
    undefined,
    {
      ...twoRunnerReads,
      [`/projects/${fixture.project.id}/agents/${fixture.agent.id}`]: {
        ...fixture.agent,
        group_id: 'group_claude',
      },
    },
    twoRunners,
  );
  await waitFor(() =>
    expect(router.state.location.pathname).toBe(
      `/runner/group_claude/agents/${fixture.project.slug}/${fixture.agent.id}`,
    ),
  );
  expect(router.state.location.hash).toBe('agent-tools');
  expect(router.state.location.search).toEqual({
    tab: 'configuration',
    connection: 'warehouse',
    project: fixture.project.slug,
  });
});

test('connect_a_system_also_allows_the_other_runner', async () => {
  const posted: Record<string, unknown>[] = [];
  const connect = async (also: boolean) => {
    openPage('/runner/group_claude/connections/new', undefined, twoRunnerReads, twoRunners);
    stopCredentialPosts(posted);
    fireEvent.click(await screen.findByRole('radio', { name: /GitHub/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const allow = await screen.findByRole('checkbox', { name: 'Also allow Runbook Runner' });
    expect(allow).not.toBeChecked();
    if (also) fireEvent.click(allow);
    fireEvent.change(screen.getByLabelText('Bearer token'), {
      target: { value: 'fixture-token-value-1234567890' },
    });
    await expectNoAxeViolations(document.body);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and connect' }));
    await waitFor(() => expect(posted).toHaveLength(also ? 2 : 1));
  };
  await connect(false);
  expect(posted[0]).toMatchObject({ groups: ['group_claude'] });
  cleanup();
  await connect(true);
  expect(posted[1]).toMatchObject({ groups: ['group_claude', fixture.group] });
});

test('connections_list_with_shared_badge_passes_axe', async () => {
  openPage(`/runner/${fixture.group}/connections`, undefined, twoRunnerReads, twoRunners);
  const card = await screen.findByRole('link', { name: /Warehouse catalog/ });
  expect(
    await within(card.closest('tr')!).findByText('Shared with Anthropic (Google Cloud)'),
  ).toBeVisible();
  await expectNoAxeViolations(document.body);
});

test('agent_on_disabled_runner_shows_warning', async () => {
  // Task 16c: an org admin turned the runner off for the agent's project.
  const status = {
    ...fixture.fixtureStatus,
    groups: fixture.fixtureStatus.groups.map((group) => ({
      ...group,
      all_projects: false,
      projects: [],
    })),
  };
  openPage('/runner/agents', undefined, proxyReads, status);
  const table = await screen.findByRole('table', { name: 'Project agents' });
  const row = within(table).getByRole('link', { name: fixture.agent.name }).closest('tr')!;
  // Beside the agent's own status, not instead of it.
  expect(within(row).getByText('Active')).toBeVisible();
  expect(within(row).getByText('Runner off')).toBeVisible();
  expect(row).toHaveTextContent(/turned off for this project in Organization settings/);
  await expectNoAxeViolations(document.body);
});

test('agent_on_disabled_runner_shows_warning_on_the_project_agents_page', async () => {
  // The project still has a runner (another group), but not the agent's.
  const status = {
    ...fixture.fixtureStatus,
    groups: [
      ...fixture.fixtureStatus.groups.map((group) => ({
        ...group,
        all_projects: false,
        projects: [],
      })),
      {
        id: 'group_other',
        name: 'Other',
        kind: 'native',
        all_projects: false,
        projects: [fixture.project.id],
      },
    ],
  };
  openPage(`/runner/agents/${fixture.project.slug}`, undefined, proxyReads, status);
  const table = await screen.findByRole('table', { name: 'Project agents' });
  const row = within(table).getByRole('link', { name: fixture.agent.name }).closest('tr')!;
  expect(within(row).getByText('Active')).toBeVisible();
  expect(within(row).getByText('Runner off')).toBeVisible();
  await expectNoAxeViolations(document.body);
});

test('shows the exceeded function limit on the runner instance', async () => {
  openPage('/runner/overview', undefined, undefined, {
    ...fixture.fixtureStatus,
    runners: fixture.fixtureStatus.runners.map((runner) => ({
      ...runner,
      function_error: 'bindings_100',
    })),
  });
  expect((await screen.findAllByText(/100 bindings per project/))[0]).toBeVisible();
});

test('shows a safe status for an unknown runner function error', async () => {
  openPage('/runner/overview', undefined, undefined, {
    ...fixture.fixtureStatus,
    runners: fixture.fixtureStatus.runners.map((runner) => ({
      ...runner,
      // Simulate an unrecognized code from a newer server.
      function_error: 'constructor' as never,
    })),
  });
  expect((await screen.findAllByText(/Functions unavailable/))[0]).toBeVisible();
  expect(screen.queryByText(/limit exceeded/)).toBeNull();
});

test.each(['native', 'anthropic'] as const)(
  'groups %s pages with and without costs access',
  (kind) => {
    for (const costs of [true, false])
      expect(sectionsFor(kind, costs)).toEqual([
        ['This runner', ['overview', 'agents', 'proposals', ...(costs ? ['costs'] : []), 'audit']],
        [
          'Resources',
          ['connections', 'credentials', ...(kind === 'anthropic' ? ['vaults'] : []), 'models'],
        ],
        ['Shared settings', ['environments', 'budgets', 'policy']],
      ]);
  },
);

test.each([
  ['agents/operations/missing', 'Agents', 'Agent'],
  ['connections/missing', 'Connections', 'Connection'],
  ['environments/missing', 'Environments', 'Environment'],
])('keeps a heading and way back when %s has been deleted', async (path, parent, name) => {
  openPage('/runner/' + fixture.group + '/' + path);
  expect(await screen.findByText('This runner resource is unavailable.')).toBeVisible();
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(name);
  const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
  expect(crumbs.getByRole('link', { name: parent })).toHaveAttribute(
    'href',
    '/runner/' + fixture.group + '/' + parent.toLowerCase() + '?project=operations',
  );
  expect(crumbs.getByText(name)).toHaveAttribute('aria-current', 'page');
});

test.each([
  ['agents/operations/agent_sample', 'Agents', fixture.agent.name],
  ['connections/warehouse', 'Connections', 'Warehouse catalog'],
  ['environments/' + fixture.environment.id, 'Environments', fixture.environment.name],
])('names the %s page and links its parent', async (path, parent, name) => {
  openPage('/runner/' + fixture.group + '/' + path);
  expect(await screen.findByRole('heading', { level: 1, name })).toBeVisible();
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
  expect(crumbs.getByText(name)).toHaveAttribute('aria-current', 'page');
  expect(crumbs.getByRole('link', { name: parent })).toHaveAttribute(
    'href',
    '/runner/' + fixture.group + '/' + parent.toLowerCase() + '?project=operations',
  );
});

test.each([false, true])(
  'shows scope beside shared titles only for several runners (%s)',
  async (multi) => {
    openPage(
      '/runner/' + fixture.group + '/environments',
      undefined,
      proxyReads,
      multi ? twoRunners : fixture.fixtureStatus,
    );
    const heading = await screen.findByRole('heading', { level: 1, name: 'Environments' });
    expect(Boolean(within(heading.parentElement!).queryByText('All runners'))).toBe(multi);
  },
);

test('overview and all-project agents links include pending proposals outside this project', async () => {
  openPage('/runner/overview');
  const review = await screen.findByRole('link', { name: 'Review 1 pending proposal' });
  const path = review.getAttribute('href')!;
  cleanup();
  openPage(path);
  expect(await screen.findByText('Change runner catalog', { exact: true })).toBeVisible();
  cleanup();
  openPage('/runner/agents');
  fireEvent.click(await screen.findByRole('button', { name: 'All projects' }));
  const waiting = await screen.findByRole('link', { name: '1 proposal waiting for review' });
  expect(waiting).toHaveAttribute(
    'href',
    '/runner/' + fixture.group + '/proposals?project=operations&tab=all',
  );
  fireEvent.click(waiting);
  expect(await screen.findByRole('combobox', { name: 'Status' })).toHaveValue('open');
  expect(await screen.findByText('Change runner catalog', { exact: true })).toBeVisible();
});

test('opens only the pending proposals counted on the project agents page', async () => {
  const proposal = { ...fixture.proposals[0], project_id: fixture.project.id };
  openPage('/runner/agents', undefined, {
    ...proxyReads,
    '/proposals': {
      items: [
        proposal,
        { ...proposal, id: 'done', status: 'approved' },
        { ...proposal, id: 'other', project_id: 'other' },
      ],
    },
  });
  const waiting = await screen.findByRole('link', { name: '1 proposal waiting for review' });
  expect(waiting).toHaveAttribute(
    'href',
    '/runner/' + fixture.group + '/proposals?project=operations&tab=project',
  );
  expect(screen.getByRole('button', { name: 'Operations', pressed: true })).toBeVisible();
  expect(screen.queryByRole('table', { name: 'Proposals' })).toBeNull();
  fireEvent.click(waiting);
  const proposals = await screen.findByRole('table', { name: 'Proposals' });
  expect(screen.getByRole('button', { name: 'Operations', pressed: true })).toBeVisible();
  expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('open');
  expect(within(proposals).getAllByRole('row')).toHaveLength(2);
  expect(within(proposals).getByText('Open')).toBeVisible();
});

test('pauses and confirms archive from the agent header', async () => {
  const user = userEvent.setup();
  const calls: string[] = [];
  const url = '*/v1/runners/:install/proxy/runner/v1/projects/project_sample/agents/agent_sample';
  openPage('/runner/agents/operations/agent_sample');
  server.use(
    http.post(url + '/pause', () => {
      calls.push('pause');
      return HttpResponse.json({});
    }),
    http.delete(url, () => {
      calls.push('archive');
      return HttpResponse.json({});
    }),
  );
  const pause = await screen.findByRole('button', { name: 'Pause agent' });
  const header = within(pause.closest<HTMLElement>('[data-slot=page-header]')!);
  await user.click(pause);
  await waitFor(() => expect(calls).toEqual(['pause']));
  await user.click(header.getByRole('button', { name: 'More' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Archive agent' }));
  expect(calls).toEqual(['pause']);
  await user.click(header.getByRole('button', { name: 'Confirm archive' }));
  await waitFor(() => expect(calls).toEqual(['pause', 'archive']));
});

test('saves only runner limits without submitting shared policy changes', async () => {
  const policy = savePolicy();
  let body: unknown;
  server.use(
    http.patch(
      '*/v1/runners/:install/proxy/runner/v1/groups/' + fixture.group,
      async ({ request }) => {
        body = await request.json();
        return HttpResponse.json({});
      },
    ),
  );
  const part = within(await screen.findByRole('region', { name: 'Runbook Runner' }));
  const zone = screen.getByLabelText('Budget time zone');
  fireEvent.change(zone, { target: { value: 'UTC' } });
  fireEvent.change(part.getByLabelText('Daily cap (USD)'), { target: { value: '3' } });
  fireEvent.click(part.getByRole('button', { name: 'Save runner budgets' }));
  await waitFor(() =>
    expect(body).toEqual({
      cost_per_day_usd: 3,
      cost_per_month_usd: null,
      concurrency: null,
      alert_threshold_percent: null,
    }),
  );
  expect(zone).toHaveValue('UTC');
  expect(policy).toEqual([]);
});

test('opens a paused agent at the status field without bypassing configuration review', async () => {
  const path = '/projects/project_sample/agents/agent_sample';
  openPage('/runner/agents/operations/agent_sample', undefined, {
    ...proxyReads,
    [path]: { ...fixture.agent, status: 'paused' },
  });
  fireEvent.click(await screen.findByRole('link', { name: 'Resume agent' }));
  const status = await screen.findByRole('combobox', { name: 'Status' });
  expect(status).toHaveValue('paused');
  await waitFor(() => expect(status).toHaveFocus());
  expect(screen.getByRole('button', { name: 'Save configuration' })).toBeVisible();
});

test('project administrators can still review proposals after following the agents link', async () => {
  openPage('/runner/agents', undefined, {
    ...proxyReads,
    '/proposals': {
      items: [
        {
          kind: 'agent.change',
          id: 'change',
          target_id: fixture.agent.id,
          status: 'open',
          diff: { project_id: fixture.project.id, name: 'agent2' },
        },
      ],
    },
  });
  server.use(
    http.get('*/v1/me', () =>
      HttpResponse.json({
        ...fixture.fixtureMe,
        org: { ...fixture.fixtureMe.org, role: 'member' },
      }),
    ),
    http.get('*/v1/projects/:project/members', () =>
      HttpResponse.json({ items: [{ user_id: fixture.fixtureUser.id, role: 'admin' }] }),
    ),
  );
  const waiting = await screen.findByRole('link', { name: '1 proposal waiting for review' });
  expect(waiting).toHaveAttribute(
    'href',
    '/runner/' + fixture.group + '/proposals?project=operations&tab=project',
  );
  fireEvent.click(waiting);
  expect(await screen.findByRole('combobox', { name: 'Status' })).toHaveValue('open');
  fireEvent.click(await screen.findByText('Review change agent'));
  expect(await screen.findByRole('button', { name: 'Approve' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'All projects' })).toBeNull();
});

test.each([10, 11])(
  'shows instance search and status filters only above ten rows (%s)',
  async (count) => {
    const last = Date.now() - 60000;
    openPage('/runner/overview', undefined, proxyReads, {
      ...fixture.fixtureStatus,
      runners: Array.from({ length: count }, (_, i) => ({
        ...fixture.fixtureStatus.runners[0],
        id: 'worker-' + i,
        last_heartbeat_at: last,
      })),
    });
    const instances = within(await screen.findByRole('table', { name: 'Instances' }));
    expect(instances.getAllByTitle(new Date(last).toLocaleString())[0]).toHaveTextContent('1m ago');
    expect(
      instances.getAllByText('Ready')[0]?.closest('[data-slot="status-pill"]'),
    ).toBeInTheDocument();
    expect(Boolean(screen.queryByRole('searchbox', { name: 'Search instances' }))).toBe(count > 10);
    expect(Boolean(screen.queryByRole('combobox', { name: 'Filter instances by status' }))).toBe(
      count > 10,
    );
  },
);

test('gives budgets separate frames, periods and thresholded search', () => {
  const base = fixture.budgetRows[0]!;
  render(
    <BudgetTable
      projects={[]}
      timeZone="UTC"
      items={[
        base,
        { ...base, period: 'month' },
        { ...base, scope: 'group' },
        { ...base, scope: 'assistant', name: 'Assistant spending' },
        ...Array.from({ length: 11 }, (_, i) => ({
          ...base,
          id: 'agent' + i,
          scope: 'agent' as const,
        })),
      ]}
    />,
  );
  for (const name of ['Organization and projects', 'This runner', 'Agents'])
    expect(screen.getByRole('region', { name })).toBeVisible();
  expect(screen.getAllByRole('searchbox')).toHaveLength(1);
  expect(screen.getByRole('link', { name: 'Assistant spending' })).toHaveAttribute(
    'href',
    '/settings/organization?tab=assistant',
  );
  const org = within(screen.getByRole('region', { name: 'Organization and projects' }));
  expect(org.getByText('Daily')).toBeVisible();
  expect(org.getByText('Monthly')).toBeVisible();
  expect(org.getByRole('columnheader', { name: 'Used / cap' })).toHaveClass('text-right');
});

test('puts chain verification beside the audit title', async () => {
  openPage('/runner/audit');
  const chain = await screen.findByText('Audit chain verified');
  expect(screen.getByRole('heading', { level: 1, name: 'Audit' }).parentElement).toContainElement(
    chain,
  );
});

test('uses singular tool count and a titled destination', async () => {
  const row = { ...fixture.existingConnections[1]!, pinned_tool_count: 1 };
  openPage('/runner/connections', undefined, { ...proxyReads, '/mcp-servers': { items: [row] } });
  expect(await screen.findByText('1 tool')).toBeVisible();
  expect(screen.getByTitle(row.url)).toHaveClass('wrap-anywhere');
  expect(screen.getByTitle(row.url)).not.toHaveClass('md:truncate');
});

test('uses the policy ETag and requires confirmation before allowing automatic expansion', async () => {
  const user = userEvent.setup();
  openPage('/runner/policy');
  const changes: unknown[] = [];
  server.use(
    http.put('*/v1/orgs/:org/runner/config-policy', async ({ request }) => {
      changes.push([request.headers.get('if-match'), await request.json()]);
      return HttpResponse.json(
        { agent_config: 'auto', revision: 1 },
        { headers: { etag: '"policy-1"' } },
      );
    }),
  );
  await user.click(
    await screen.findByRole('radio', { name: /Allow changes that can expand access/ }),
  );
  const save = screen.getByRole('button', { name: 'Save agent permissions' });
  expect(save).toBeDisabled();
  await user.click(screen.getByRole('checkbox', { name: /grant access without approval/ }));
  await user.click(save);
  await waitFor(() => expect(changes).toEqual([['"policy-0"', { agent_config: 'auto' }]]));
});

test.each(['approve', 'reject', 'withdraw'] as const)(
  'shows a frozen review and sends the signed digest to %s',
  async (action) => {
    const item = {
      id: 'cfg_aa',
      kind: 'config.v1',
      status: 'open',
      diff: { resource: 'agents', operation: 'edit', fields: ['instructions'] },
      proposed_by: 'sponsor',
      review_digest: 'frozen',
      can_withdraw: true,
    };
    const read = {
      ...item,
      review: {
        before: { config: { instructions: 'Original instruction', skills: ['keep'] } },
        after: { config: { instructions: 'New instruction', skills: ['keep'] } },
      },
    };
    const received: unknown[] = [];
    openPage('/runner/proposals', undefined, {
      ...proxyReads,
      '/proposals': { items: [item] },
      '/proposals/cfg_aa': read,
    });
    const withdraw = action === 'withdraw';
    server.use(
      (withdraw ? http.patch : http.post)(
        '*/v1/runners/:install/proxy/runner/v1/proposals/cfg_aa' + (withdraw ? '' : '/' + action),
        async ({ request }) => {
          received.push([!!request.headers.get('idempotency-key'), await request.json()]);
          return new HttpResponse(null, { status: 204 });
        },
      ),
    );
    const user = userEvent.setup();
    await user.click(await screen.findByText('Review changes'));
    expect(
      await screen.findByText(/Original instruction/, { selector: '[data-slot=diff-view] *' }),
    ).toBeVisible();
    expect(
      screen.getByText(/New instruction/, { selector: '[data-slot=diff-view] *' }),
    ).toBeVisible();
    expect(screen.queryByText('Skills')).toBeNull();
    await user.click(screen.getByRole('button', { name: new RegExp('^' + action + '$', 'i') }));
    await waitFor(() =>
      expect(received).toEqual([
        [true, { review_digest: 'frozen', ...(withdraw ? { action } : {}) }],
      ]),
    );
  },
);

test('closes an unconfirmed revocation with the displayed attempt and digest', async () => {
  const item = {
    ...fixture.proposals[0],
    id: 'pending',
    kind: 'credential.change',
    diff: { operation: 'revoke' },
    review_digest: 'review',
    retry_attempt: 'attempt',
    status: 'open',
  };
  const received: unknown[] = [];
  openPage('/runner/proposals', undefined, { ...proxyReads, '/proposals': { items: [item] } });
  server.use(
    http.post(
      '*/v1/runners/:install/proxy/runner/v1/proposals/pending/reject',
      async ({ request }) => {
        received.push(await request.json());
        return new HttpResponse(null, { status: 204 });
      },
    ),
  );
  const user = userEvent.setup();
  await user.click(await screen.findByText('Review revoke credential'));
  expect(
    screen.getByText(/This does not undo a change that the provider may already have made/),
  ).toBeVisible();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
  await user.click(screen.getByRole('button', { name: 'Close without retrying' }));
  await waitFor(() =>
    expect(received).toEqual([{ review_digest: 'review', retry_attempt: 'attempt' }]),
  );
});

test.each(['0.5.2', undefined, 'unknown', '0.6.0', '1.0.0'])(
  'audit verification follows the runner API release %s',
  async (version) => {
    openPage('/runner/audit', undefined, proxyReads, { ...fixture.fixtureStatus, version });
    await screen.findByRole('table', { name: 'Runner audit' });
    if (version === '0.6.0' || version === '1.0.0')
      expect(screen.getByRole('button', { name: 'Verify chain' })).toBeVisible();
    else {
      expect(screen.queryByRole('button', { name: 'Verify chain' })).toBeNull();
      expect(screen.getByText(/Upgrade the runner to 0.6.0/)).toBeVisible();
    }
  },
);

test.each(['0.5.2', '0.6.0', undefined])(
  'restore sends only supported agent fields on %s',
  async (version) => {
    const path = `/projects/${fixture.project.id}/agents/${fixture.agent.id}`;
    const current = { ...fixture.agent, current_version_id: 'new' };
    const bodies: Record<string, unknown>[] = [];
    openPage(
      '/p/operations/agents/agent_sample?tab=versions',
      undefined,
      {
        ...proxyReads,
        [path]: current,
        [path + '/versions']: {
          items: [
            { id: 'new', version: 2, config: current.config },
            { id: 'old', version: 1, config: { ...current.config, instructions: 'Earlier' } },
          ],
        },
      },
      { ...fixture.fixtureStatus, version },
    );
    server.use(
      http.patch('*/v1/runners/:install/proxy/runner/v1' + path, async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ version_id: 'restored' });
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Restore version 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm restore' }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]?.instructions).toBe('Earlier');
    if (version === '0.6.0') expect(bodies[0]?.expected_version_id).toBe('new');
    else expect(bodies[0]).not.toHaveProperty('expected_version_id');
  },
);

test.each(['sealed', 'gcp-secret-manager'])(
  'PagerDuty creates a managed write credential with %s vault entry',
  async (source) => {
    const vault = await vaultFixture();
    openPage('/runner/connections/new', undefined, proxyReads, {
      ...fixture.fixtureStatus,
      vault_identity_key: vault.identityKey,
    });
    server.use(...vault.handlers);
    fireEvent.click(await screen.findByRole('radio', { name: /PagerDuty/ }));
    expect(screen.queryByLabelText('MCP server URL')).toBeNull();
    const secret = 'fake-pagerduty-routing-secret';
    const resource = 'projects/ops/secrets/oncall';
    if (source === 'sealed')
      fireEvent.change(screen.getByLabelText('Integration key'), { target: { value: secret } });
    else {
      fireEvent.change(screen.getByLabelText('Secret source'), { target: { value: source } });
      fireEvent.change(screen.getByLabelText('Secret resource name'), {
        target: { value: resource },
      });
    }
    fireEvent.click(screen.getByRole('checkbox', { name: 'Operations' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add PagerDuty' }));
    await waitFor(() => expect(vault.bodies.secret).toHaveProperty('blob'));
    expect(vault.bodies.credential).toMatchObject({
      name: 'pagerduty-events',
      type: 'api-key',
      label: 'write',
      sharing: { projects: [fixture.project.id] },
      config: {
        hosts: ['events.pagerduty.com'],
        auth_placement: { kind: 'json_body', pointer: '/routing_key' },
        request_policy: { max_requests: 1 },
        ...(source !== 'sealed' && {
          secret_source: { resource, version: 'latest', type: source },
        }),
      },
    });
    expect(JSON.stringify(vault.bodies)).not.toContain(secret);
  },
);

test.each([
  ['Assistant', 'assistant-profile', 'anthropic/claude-opus-5-6-20261130'],
  ['Summaries', 'summaries-profile', 'anthropic/claude-haiku-5-5'],
])(
  'opens the %s profile preset with low effort and all projects without saving',
  async (name, hash, model) => {
    openPage('/runner/' + fixture.group + '/models#' + hash, undefined, {
      ...proxyReads,
      '/credentials': {
        items: [
          {
            id: 'model-key',
            status: 'active',
            type: 'model-provider',
            sharing: { projects: 'all' },
            delivery: ['model'],
            groups: [fixture.group],
          },
        ],
      },
      '/providers': {
        items: [
          {
            ...fixture.provider,
            credential_id: 'model-key',
            models: [...fixture.provider.models, { ...fixture.provider.models[0], id: model }],
          },
        ],
      },
    });
    const form = within(await screen.findByRole('dialog', { name: 'Add model profile' }));
    expect(await form.findByLabelText('Profile name')).toHaveValue(name);
    expect(form.getByLabelText('Provider')).toHaveValue(fixture.provider.id);
    expect(form.getByLabelText('Model')).toHaveValue(model);
    expect(form.getByLabelText('Reasoning effort')).toHaveValue('low');
    expect(form.getByLabelText('Project access')).toHaveValue('all');
  },
);
