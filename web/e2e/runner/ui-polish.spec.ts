import { rejectInvalidCatalogWrite } from './catalog.ts';
import { expect, test, type Page } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { template } from '../../src/features/functions/contract.ts';
import * as fixture from './fixtures.ts';

const anthro = 'group_claude_google';
const native = `/runner/${fixture.group}`;
const claude = `/runner/${anthro}`;
const support = { id: 'project_support', slug: 'support', title: 'Support', org_id: fixture.org };
const workspace = `/p/${fixture.project.slug}`;
const runbook = 'rb_smoke';
const functionVersion = {
  entry: {
    name: 'greet',
    reference: 'functions/greet.py',
    family: 'python',
    version: { function_id: 'fn_greet', version: 2, digest: 'fixture' },
    profiles: ['python@3.12'],
  },
  author: { kind: 'human', user_id: fixture.fixtureUser.id },
  created_at_ms: Date.now(),
  used_by_count: 1,
};
const runSource = `apiVersion: therunbook.app/v1
kind: Runbook
metadata: { id: smoke, title: Smoke check }
spec:
  steps:
    - id: verify
      title: Verify service health
      actor: human
      instructions: Confirm the public endpoint is healthy.
    - id: check
      title: Check deployment status
      actor: human
      instructions: Confirm the deployment has stabilized.
`;
const shots = fileURLToPath(
  new URL('../../../.superpowers/sdd/2026-12-04-v0.2.4/shots/', import.meta.url),
);
const now = Date.now();
const runs = Array.from({ length: 52 }, (_, index) => ({
  id: `exe_fixture_${index + 1}`,
  title: index < 26 ? `Smoke check ${index + 1}` : `Nightly health check ${index + 1}`,
  project_id: fixture.project.id,
  runbook_id: runbook,
  runbook_slug: 'smoke',
  runbook_version: 1,
  schema_revision: 1,
  phase: 'ordinary',
  amended: false,
  amendments: [],
  stale_step_ids: [],
  status: 'succeeded',
  tags: ['production'],
  completed_at_ms: now - index * 3600_000,
  started_at_ms: now - index * 3600_000 - 90_000,
  created_at_ms: now - index * 3600_000 - 90_000,
  progress: { total: 2, done: 2 },
  fields: {},
  inputs: {},
  created_by: `human:${fixture.fixtureUser.id}`,
}));
const run = runs[0]!;
const steps = ['verify', 'check'].map((path, index) => ({
  id: `step_${path}`,
  step_run_id: `step_${path}`,
  path,
  title: index === 0 ? 'Verify service health' : 'Check deployment status',
  status: 'succeeded',
  kind: 'task',
  actor_kind: 'human',
  task_actor: 'human',
  attempt: 1,
  schema_revision: 1,
  outputs: {},
  evidence: [],
  memory_read: [],
  logs: { href: '', next_cursor: null },
  checklist: [],
  eligible_recipients: [],
  amendments: [],
  amended: false,
  stale: false,
  satisfied: true,
  exhausted: false,
}));

async function fakeApp(page: Page, role = 'owner') {
  await page.addInitScript(() => localStorage.setItem('runbook.session.kind.v1', 'cookie'));
  await page.route('**/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const proxy = url.pathname.split('/proxy/runner/v1')[1];
    const json = (data: unknown) => route.fulfill({ json: data });
    const list = (items: unknown[] = [], next_cursor: string | null = null) =>
      json({ items, next_cursor });
    const agents = (group: string, name: string) => [{ ...fixture.agent, group_id: group, name }];
    if (proxy) {
      const rejection = rejectInvalidCatalogWrite(route, proxy);
      if (rejection) return rejection;
      if (proxy === '/setup-progress')
        return list([
          {
            project_id: fixture.project.id,
            group_id: anthro,
            agent_id: fixture.agent.id,
            archived: false,
            has_tool: true,
            execution_id: run.id,
          },
        ]);
      if (proxy === '/providers')
        return list([{ ...fixture.provider, type: 'anthropic-google-cloud' }]);
      if (proxy === '/credentials')
        return list([
          { ...fixture.credentialRow, groups: [anthro], sharing: { projects: [support.id] } },
        ]);
      if (proxy === '/mcp-servers') return list(fixture.existingConnections);
      if (proxy === '/profiles') return list([fixture.profile]);
      if (proxy === '/environments') return list([fixture.environment]);
      if (proxy === `/projects/${fixture.project.id}/agents`)
        return list(agents(anthro, 'warehouse-checker'));
      if (proxy === `/projects/${support.id}/agents`)
        return list(
          agents(anthro, 'ticket-triage').map((agent) => ({ ...agent, id: 'agent_support' })),
        );
      if (proxy.endsWith('/activity'))
        return json({ recent: [{ ...steps[0], execution_id: run.id }] });
      return list();
    }
    switch (url.pathname) {
      case '/v1/meta':
        return json({ capabilities: { functions: true } });
      case '/v1/me':
        return json({
          ...fixture.fixtureMe,
          org: { ...fixture.fixtureMe.org, role },
          credential: {
            ...fixture.fixtureMe.credential,
            scopes: [
              ...fixture.fixtureMe.credential.scopes,
              'runbooks:read',
              'executions:read',
              'runbooks:write',
              'webhooks:manage',
            ],
          },
        });
      case '/v1/orgs':
        return list([{ ...fixture.fixtureMe.org, title: 'Northstar' }]);
      case `/v1/orgs/${fixture.org}/projects`:
        return list([fixture.fixtureProject, support]);
      case `/v1/orgs/${fixture.org}/runner`:
        return json({
          ...fixture.fixtureStatus,
          groups: [
            ...fixture.fixtureStatus.groups,
            {
              id: anthro,
              name: 'Claude',
              kind: 'anthropic',
              projects: [fixture.project.id, support.id],
            },
          ],
          runners: [
            ...fixture.fixtureStatus.runners,
            {
              ...fixture.fixtureStatus.runners[0],
              id: 'runner_claude',
              group_id: anthro,
              name: 'Claude',
              kind: 'anthropic',
            },
          ],
        });
      case `/v1/projects/${fixture.project.id}/runbooks`:
        return list([
          {
            runbook_id: runbook,
            project_id: fixture.project.id,
            slug: 'smoke',
            title: 'Smoke check',
            latest_version: 1,
          },
        ]);
      case `/v1/projects/${fixture.project.id}/executions`:
        return url.searchParams.has('cursor')
          ? list(runs.slice(26))
          : list(runs.slice(0, 26), 'page-2');
      case `/v1/projects/${fixture.project.id}/functions/greet`:
        return route.fulfill({
          json: { ...functionVersion, source: template('python') },
          headers: { etag: '"greet-2"' },
        });
      case `/v1/projects/${fixture.project.id}/functions`:
        return list([
          functionVersion,
          ...Array.from({ length: 26 }, (_, index) => ({
            ...functionVersion,
            entry: {
              ...functionVersion.entry,
              name: `transform-${index + 1}`,
              family: 'typescript',
              version: {
                ...functionVersion.entry.version,
                function_id: `fn_transform_${index + 1}`,
              },
            },
          })),
        ]);
      case `/v1/projects/${fixture.project.id}/functions/greet/versions`:
        return list([functionVersion]);
      case `/v1/projects/${fixture.project.id}/function-policy`:
        return json({ enabled: true, group_id: fixture.group, revision: 1 });
      case `/v1/projects/${fixture.project.id}/members`:
      case `/v1/projects/${support.id}/members`:
        return list([{ user_id: fixture.fixtureUser.id, role: 'admin' }]);
      case `/v1/executions/${run.id}`:
        return json({ ...run, steps });
      case `/v1/executions/${run.id}/report`:
        return json({ header: { ...run, steps }, sections: steps });
      case `/v1/executions/${run.id}/comments`:
        return json({
          can_moderate: false,
          can_post: true,
          recipients: [],
          revision: 0,
          total: 0,
          untrusted_comments: [],
        });
      case `/v1/runbooks/${runbook}/versions/1`:
        return json({ source: runSource });
      default:
        return list();
    }
  });
}

test('partly selected webhook event groups show a dash or the native forced-colors state', async ({
  page,
}) => {
  await fakeApp(page);
  await page.goto(`${workspace}/webhooks`);
  await page.getByRole('button', { name: 'Add webhook' }).first().click();
  await page.getByRole('checkbox', { name: /Run started/ }).check();
  const runs = page.getByRole('checkbox', { name: 'Runs', exact: true });
  await expect(runs).toBeChecked({ indeterminate: true });
  const dash = () =>
    runs.evaluate((element) => {
      const mark = getComputedStyle(element, '::before');
      return mark.content !== 'none' && parseFloat(mark.width) > parseFloat(mark.height);
    });
  expect(await dash()).toBe(true);
  await page.emulateMedia({ forcedColors: 'active' });
  await expect(runs).toHaveCSS('appearance', 'auto');
  expect(await dash()).toBe(false);
  await expect(runs).toBeChecked({ indeterminate: true });
});

test('runner navigation shares project selection, preserves links and returns to workspace', async ({
  page,
}, info) => {
  await fakeApp(page);
  const mobile = info.project.name.startsWith('phone');
  const screenshot = async (name: string) => {
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
      .toBeLessThanOrEqual(0);
    if (info.project.name.endsWith('-light'))
      await page.screenshot({
        path: `${shots}${mobile ? 'mobile' : 'desktop'}/${name}.png`,
        animations: 'disabled',
      });
  };
  const menu = async () => {
    if (mobile && !(await page.getByRole('dialog', { name: 'Navigation Menu' }).isVisible()))
      await page.getByRole('button', { name: 'Open navigation menu' }).click();
  };
  const runnerPages = page.getByRole('navigation', { name: 'Runner pages' });

  await page.goto(`${workspace}/executions?status=succeeded`);
  await expect(page.getByRole('link', { name: 'Smoke check 1', exact: true })).toBeVisible();
  await menu();
  await expect(page.getByRole('navigation', { name: 'Runners' })).toBeVisible();
  await screenshot('workspace-sidebar');
  await page
    .getByRole('navigation', { name: 'Runners' })
    .getByRole('link', { name: /Anthropic/ })
    .click();
  await expect(page).toHaveURL(`${claude}/overview?project=operations`);
  await expect(page.getByRole('button', { name: 'Setup complete' })).toHaveCount(0);
  await page.getByText('Runner diagnostics', { exact: true }).click();
  await expect(page.getByRole('link', { name: 'A first step ran' })).toHaveAttribute(
    'href',
    `/x/${run.id}`,
  );
  for (const label of ['A model profile works', 'A first step ran']) {
    await expect(
      page.getByRole('listitem').filter({ has: page.getByRole('link', { name: label }) }),
    ).toContainText('Done');
  }
  await menu();
  await expect(page.getByRole('combobox', { name: 'Switch runner' })).toHaveValue(anthro);
  await expect(page.getByRole('option', { name: 'Anthropic (Google Cloud)' })).toHaveCount(1);
  await runnerPages.getByRole('link', { name: 'Agents', exact: true }).click();
  await expect(page.getByRole('link', { name: 'warehouse-checker', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'All projects' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await page.getByRole('button', { name: 'All projects' }).click();
  await expect(page.getByRole('link', { name: 'ticket-triage', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'All projects' }).click();
  await menu();
  await screenshot('runner-agents');
  await page.getByRole('button', { name: /Project: Operations/ }).click();
  await page.getByRole('menuitem', { name: /Support/ }).click();
  await expect(page).toHaveURL(`${claude}/agents?project=support`);
  if (mobile && (await page.getByRole('dialog', { name: 'Navigation Menu' }).isVisible()))
    await page.keyboard.press('Escape');
  await expect(page.getByRole('link', { name: 'ticket-triage', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('link', { name: 'ticket-triage', exact: true })).toBeVisible();
  await menu();
  await runnerPages.getByRole('link', { name: 'Vaults' }).click();
  await expect(page).toHaveURL(`${claude}/vaults?project=support`);
  await menu();
  await screenshot('runner-vaults');
  await page.getByRole('combobox', { name: 'Switch runner' }).selectOption(fixture.group);
  await expect(page).toHaveURL(`${native}/overview?project=support`);
  await menu();
  await expect(runnerPages.getByRole('link', { name: 'Vaults' })).toHaveCount(0);
  await page.getByRole('link', { name: /Back to workspace/ }).click();
  await expect(page).toHaveURL(`${workspace}/executions?status=succeeded`);
  await page.goto(`${workspace}/executions?status=succeeded`);
  await menu();
  await page
    .getByRole('navigation', { name: 'Runners' })
    .getByRole('link', { name: /Runbook Runner/ })
    .click();
  await menu();
  await page.getByRole('link', { name: /Back to workspace/ }).click();
  await expect(page).toHaveURL(`${workspace}/executions?status=succeeded`);
  await page.goto('/runner/agents/support');
  await expect(page).toHaveURL(`${native}/agents?project=support`);
  await page.goto(`${claude}/connections?project=support`);
  await expect(page.getByRole('link', { name: 'Warehouse catalog' })).toHaveCount(0);
  await page.getByRole('button', { name: 'All projects' }).click();
  await expect(page.getByRole('link', { name: 'Warehouse catalog' })).toBeVisible();
  await page.goto(`${claude}/credentials?project=operations`);
  const credentials = page.getByRole('table', { name: 'Credentials' });
  await expect(credentials).toHaveCount(0);
  await page.getByRole('button', { name: 'All projects' }).click();
  await expect(credentials.getByRole('button', { name: fixture.credentialRow.name })).toBeVisible();
});

test('table cursor and search, contract editor, and run graph', async ({ page }, info) => {
  await fakeApp(page);
  const screenshot = async (name: string) => {
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
      .toBeLessThanOrEqual(0);
    if (info.project.name.endsWith('-light'))
      await page.screenshot({
        path: `${shots}${info.project.name.startsWith('phone') ? 'mobile' : 'desktop'}/${name}.png`,
        animations: 'disabled',
        fullPage: name === 'function-contract',
      });
  };
  await page.goto(`${workspace}/executions?status=succeeded`);
  const search = page.getByRole('searchbox', { name: 'Search runs' });
  await search.fill('Smoke');
  await expect(page.getByRole('table', { name: 'Runs' })).toBeVisible();
  await screenshot('runs');
  if (info.project.name.startsWith('desktop')) {
    await page.evaluate(() => window.scrollTo(0, 650));
    const sidebar = page.locator('[data-slot="app-shell-sidebar"]');
    await expect.poll(async () => Math.round((await sidebar.boundingBox())?.y ?? -1)).toBe(0);
  }
  await search.fill('Nightly');
  await expect(page.getByText('No matching rows')).toBeVisible();
  await page.getByRole('button', { name: 'Load more' }).click();
  await expect(page.getByRole('link', { name: 'Nightly health check 27' })).toBeVisible();
  if (info.project.name.startsWith('phone')) {
    const sort = page.getByRole('combobox', { name: 'Sort runs by column' });
    const runs = page.getByRole('table', { name: 'Runs' });
    await expect(runs.locator('thead')).toHaveCSS('clip-path', 'inset(50%)');
    await expect(runs.getByRole('columnheader', { name: 'Run', exact: true })).toHaveCount(1);
    await expect(runs.getByRole('button', { name: 'Run', exact: true })).toHaveCount(0);
    const row = runs.getByRole('rowgroup').last().getByRole('row').first();
    await expect(row.getByRole('cell').first()).toHaveAccessibleName(/Nightly health check/);
    await expect(row).toHaveCSS('display', 'grid');
    await expect(row.locator('td').first()).toHaveCSS('grid-column-end', '-1');
    await expect(row.locator('td[data-label="Duration"]')).toHaveCSS('text-align', 'left');
    await sort.selectOption('Run');
    await expect(sort).toHaveValue('Run');
    await expect(runs.locator('th').first()).toHaveAttribute('aria-sort', 'ascending');
  } else {
    await page.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(page.getByRole('columnheader', { name: 'Run', exact: true })).toHaveAttribute(
      'aria-sort',
      'ascending',
    );
  }
  await page.reload();
  await expect(search).toHaveValue('Nightly');

  await page.goto(`${workspace}/functions`);
  await expect(page.getByText('Page 1 of 2 · Paginated in your browser')).toBeVisible();
  await page.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(page.getByRole('link', { name: 'transform-26' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Filter functions by runtime' }).selectOption('Python');
  await expect(page.getByRole('link', { name: 'greet', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'transform-26' })).toHaveCount(0);

  const worker = page.waitForEvent('worker', {
    predicate: (worker) => worker.url().includes('editor.worker'),
  });
  await page.goto(`${workspace}/functions/greet`);
  await expect(
    page.getByRole('navigation', { name: 'Breadcrumb' }).getByText('greet', { exact: true }),
  ).toBeVisible();
  const editor = page.getByTestId('function-editor');
  await expect(editor.locator('.view-lines')).toBeVisible();
  await editor.getByRole('textbox').first().focus();
  await worker;
  const panel = page.getByRole('region', { name: 'Function contract' });
  await expect(panel.getByText('None declared')).toBeVisible();
  await screenshot('function-contract');
  await panel.getByRole('button', { name: 'Edit contract' }).click();
  await panel.getByRole('button', { name: 'Add input' }).click();
  await panel.getByRole('textbox', { name: 'Name', exact: true }).nth(1).fill('department');
  await panel.getByRole('button', { name: 'Apply contract' }).click();
  await expect(panel.getByText('department', { exact: true })).toBeVisible();
  await expect(editor.locator('.view-lines')).toContainText('department');

  await page.goto(`/x/${run.id}?view=graph`);
  const comments = page.getByRole('region', { name: 'Comments', exact: true });
  await expect(comments.getByText('No comments yet.')).toBeVisible();
  await expect(comments.getByPlaceholder('Add a comment')).toBeVisible();
  const budget = page.getByText('Step budget:', { exact: true });
  await expect(budget).toBeVisible();
  const node = page.getByRole('button', { name: /Verify service health/ });
  await expect(node).toBeVisible();
  expect((await budget.boundingBox())!.y).toBeLessThan((await node.boundingBox())!.y);
  await screenshot('run-graph');
});

test('members do not get the all-projects filter', async ({ page }) => {
  await fakeApp(page, 'member');
  await page.goto(`${claude}/agents?project=support`);
  await expect(page.getByRole('table', { name: 'Project agents' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'All projects' })).toHaveCount(0);
});
