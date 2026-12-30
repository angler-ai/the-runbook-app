import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryHistory } from '@tanstack/react-router';
import { http, HttpResponse, delay } from 'msw';
import { test, expect, afterEach, vi } from 'vitest';
import * as csv from './csv';
import { dateRange } from './filters';
import { App } from '../../App';
import { sessionStore } from '../../api/token-store';
import { createAppRouter } from '../../routes/router';
import { server } from '../../test/msw/server';
import { fixtureMe, fixtureProject, fixtureStatus } from '../../../e2e/runner/fixtures';

const PROJECT = 'prj_01JABCDEFGHJKMNPQRSTVWXYZ1';

afterEach(() => {
  sessionStore.clearCookieSession();
  localStorage.clear();
});
const path = '/settings/organization?tab=analytics';
const metrics = {
  runs: 10,
  finished: 10,
  succeeded: 9,
  failed: 1,
  cancelled: 0,
  success_rate: 0.9,
  total_usd: 1.25,
  model_usd: 1.25,
  compute_usd: 0,
  cost_per_run_usd: 0.125,
  duration_p50_ms: 2000,
  duration_p95_ms: 9000,
  approval_wait_p50_ms: 1000,
  input_tokens: 12,
  output_tokens: 4,
  cached_tokens: 1,
  untied_usd: 0,
};
function openPage(
  url = path,
  role = 'owner',
  projects: string[] | null = null,
  scopes = [...fixtureMe.credential.scopes, 'executions:read', 'runbooks:read'],
) {
  sessionStore.setCookieSession();
  const requests: URL[] = [];
  server.use(
    http.get('*/v1/me', () =>
      HttpResponse.json({
        ...fixtureMe,
        org: { ...fixtureMe.org, role },
        credential: { ...fixtureMe.credential, projects, scopes },
      }),
    ),
    http.get('*/v1/orgs', () => HttpResponse.json({ items: [fixtureMe.org] })),
    http.get('*/v1/orgs/:org/projects', () => HttpResponse.json({ items: [fixtureProject] })),
    ...[
      'orgs/:org/users',
      'orgs/:org/teams',
      'projects/:project/runbooks',
      'projects/:project/executions',
      'projects/:project/members',
    ].map((p) => http.get('*/v1/' + p, () => HttpResponse.json({ items: [] }))),
    http.get('*/v1/orgs/:org/runner', () =>
      HttpResponse.json({
        ...fixtureStatus,
        groups: ['native', 'anthropic'].map((kind) => ({
          ...fixtureStatus.groups[0],
          kind,
          id: kind,
        })),
        runners: ['native', 'anthropic'].map((kind) => ({
          ...fixtureStatus.runners[0],
          group_id: kind,
          id: kind,
        })),
      }),
    ),
    http.get('*/v1/runners/:install/proxy/runner/v1/*', () => HttpResponse.json({ items: [] })),
    http.get('*/v1/orgs/:org/analytics/:report', ({ request, params }) => {
      const url = new URL(request.url);
      requests.push(url);
      const q = url.searchParams;
      if (params.report === 'summary')
        return HttpResponse.json({
          current: { ...metrics, total_usd: q.get('from') === dateRange('last').from ? 54 : 12 },
          previous: metrics,
          from: q.get('from'),
          to: q.get('to'),
          tz: q.get('tz'),
          data_since: '2099-01-01',
        });
      if (params.report === 'series')
        return HttpResponse.json({
          bucket: q.get('bucket'),
          split: q.get('split'),
          points: [
            {
              ...metrics,
              date: '2026-12-01',
              key: q.get('split') === 'runner_group' ? 'native' : PROJECT,
              label: 'Operations',
            },
          ],
        });
      return HttpResponse.json({
        by: q.get('by'),
        truncated: false,
        items: [
          {
            ...metrics,
            key: q.get('by') === 'runner_group' ? 'native' : PROJECT,
            label: 'Operations',
            share: 1,
            step_runs: 5,
            step_failures: 1,
            attempts: 6,
            project_label: 'Support',
          },
        ],
      });
    }),
  );
  const router = createAppRouter(createMemoryHistory({ initialEntries: [url] }));
  render(<App router={router} />);
  return { router, requests };
}
test.each(['owner', 'admin'])('%s sees analytics and period context', async (role) => {
  openPage(path, role);
  expect(await screen.findByText('Runs by outcome')).toBeVisible();
  expect(screen.getByRole('tab', { name: 'Analytics' })).toHaveAttribute('aria-selected', 'true');
  expect(screen.getByText(/No compute cost was recorded in this period/i)).toBeVisible();
  expect(screen.getByText(/History starts on 2099-01-01/)).toBeVisible();
});
test.each([
  ['member', null],
  ['admin', ['prj_01JABCDEFGHJKMNPQRSTVWXYZ1']],
] as const)('blocks %s with restricted access', async (role, projects) => {
  const { requests } = openPage(path, role, projects ? [...projects] : null);
  await screen.findByText(
    role === 'member' ? 'Ask an organization admin' : 'Members & Invitations',
  );
  expect(screen.queryByRole('tab', { name: 'Analytics' })).toBeNull();
  expect(requests).toHaveLength(0);
});
test('views, repeated filters, CSV and leaving analytics', async () => {
  const user = userEvent.setup();
  const { requests, router } = openPage(path + '&status=failed&status=succeeded');
  await screen.findByText('Runs by outcome');
  expect(requests[0]!.searchParams.getAll('status')).toEqual(['failed', 'succeeded']);
  await user.click(screen.getByRole('button', { name: 'Remove Status Failed' }));
  await waitFor(() =>
    expect(requests.at(-1)?.searchParams.getAll('status')).toEqual(['succeeded']),
  );
  await user.click(screen.getByRole('tab', { name: 'Runbooks' }));
  await screen.findByText('Operations');
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, {
      createObjectURL: () => 'blob:test',
      revokeObjectURL: () => {},
    }),
  );
  fireEvent.click(screen.getByRole('button', { name: /Export CSV/ }));
  expect(download).toHaveBeenCalled();
  await user.click(screen.getByRole('tab', { name: 'Costs' }));
  await screen.findByRole('table', { name: 'Cost by runner' });
  fireEvent.change(screen.getByLabelText('Split by'), { target: { value: 'model' } });
  await screen.findByRole('table', { name: 'Cost by model' });
  expect(requests.some((u) => u.searchParams.get('split') === 'model')).toBe(true);
  await user.click(screen.getByRole('tab', { name: 'Reliability' }));
  await screen.findByRole('table', { name: 'Longest approval waits' });
  expect(requests.some((u) => u.searchParams.get('sort') === 'step_failures')).toBe(true);
  await user.click(screen.getByRole('tab', { name: 'Projects' }));
  await waitFor(() => expect(router.state.location.search).toEqual({ tab: 'projects' }));
});
test('shows loading then an empty period', async () => {
  openPage();
  server.use(
    http.get('*/v1/orgs/:org/analytics/summary', async () => {
      await delay(100);
      return HttpResponse.json({
        current: { ...metrics, runs: 0, total_usd: 0 },
        previous: metrics,
      });
    }),
  );
  await screen.findByText('Loading analytics…');
  expect(await screen.findByText('No activity in this period')).toBeVisible();
});
test('offers retry on failure', async () => {
  openPage();
  server.use(
    http.get('*/v1/orgs/:org/analytics/summary', () => new HttpResponse(null, { status: 403 })),
  );
  expect(await screen.findByText('Could not load analytics')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeVisible();
});
test.each(['native', 'anthropic'])(
  'runner costs stay scoped to %s and use calendar months',
  async (group) => {
    const { requests, router } = openPage(
      '/runner/' + group + '/costs?runner_group=other&from=2025-01-01&to=2025-01-31',
    );
    const report = await screen.findByRole('table', { name: 'Cost by runbook' });
    expect(within(report).getByRole('columnheader', { name: 'Cost' })).toHaveClass('text-right');
    const controls = screen.getByRole('button', { name: 'Add filter' }).parentElement!;
    for (const name of ['Date range', 'Group by', 'Split by'])
      expect(within(controls).getByLabelText(name)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Costs' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('This month', { selector: 'dt' }).closest('div')).toHaveTextContent(
      '$12.00',
    );
    expect(screen.getByText('Last month', { selector: 'dt' }).closest('div')).toHaveTextContent(
      '$54.00',
    );
    expect(screen.getByText('Average per run').closest('div')).toHaveTextContent('$0.13');
    for (const preset of ['this', 'last'] as const) {
      const { from, to } = dateRange(preset);
      expect(
        requests.some(
          (u) =>
            u.pathname.endsWith('/summary') &&
            u.searchParams.get('from') === from &&
            u.searchParams.get('to') === to,
        ),
      ).toBe(true);
    }
    expect(requests.some((u) => u.searchParams.get('bucket') === 'day')).toBe(true);
    fireEvent.change(screen.getByLabelText('Group by'), { target: { value: 'month' } });
    await waitFor(() =>
      expect(requests.some((u) => u.searchParams.get('bucket') === 'month')).toBe(true),
    );
    expect(router.state.location.search).toMatchObject({ bucket: 'month', from: '2025-01-01' });
    for (const split of ['agent', 'model']) {
      fireEvent.change(screen.getByLabelText('Split by'), { target: { value: split } });
      await screen.findByRole('table', { name: 'Cost by ' + split });
      expect(
        requests.some(
          (u) => u.searchParams.get('split') === split && u.searchParams.get('bucket') === 'month',
        ),
      ).toBe(true);
      expect(requests.some((u) => u.searchParams.get('by') === split)).toBe(true);
    }
    for (const url of requests) {
      expect(url.searchParams.getAll('runner_group')).toEqual([group]);
      expect(url.searchParams.has('project')).toBe(false);
      expect(url.searchParams.get('tz')).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    }
  },
);
test('member has no Costs page, link or request', async () => {
  const { requests } = openPage('/runner/native/costs', 'member');
  await screen.findByText('You do not have access to runner costs.');
  expect(screen.queryByRole('link', { name: 'Costs' })).toBeNull();
  expect(requests).toHaveLength(0);
});

test('runner project filter survives navigation and ignores unrelated URL keys', async () => {
  const { router, requests } = openPage(
    '/runner/native/costs?project=operations&projects=prj_01JABCDEFGHJKMNPQRSTVWXYZ0&unknown=skip',
  );
  server.use(
    http.get('*/v1/orgs/:org/analytics/breakdown', ({ request }) => {
      const q = new URL(request.url).searchParams;
      if (q.get('by') !== 'project') return;
      return HttpResponse.json({
        by: 'project',
        truncated: false,
        items: q.has('project') ? [] : [{ key: PROJECT, label: 'Operations' }],
      });
    }),
  );
  const user = userEvent.setup();
  await screen.findByRole('table', { name: 'Cost by runbook' });
  expect(
    requests.every(
      (u) =>
        u.searchParams.get('project') === 'prj_01JABCDEFGHJKMNPQRSTVWXYZ0' &&
        !u.searchParams.has('unknown'),
    ),
  ).toBe(true);
  await user.click(screen.getByRole('button', { name: 'Add filter' }));
  await user.click(
    await within(screen.getByRole('dialog')).findByRole('button', { name: /Operations/ }),
  );
  await waitFor(() =>
    expect(router.state.location.search).toMatchObject({
      project: 'operations',
      projects: ['prj_01JABCDEFGHJKMNPQRSTVWXYZ0', 'prj_01JABCDEFGHJKMNPQRSTVWXYZ1'],
    }),
  );
  await waitFor(() =>
    expect(
      requests.findLast((u) => u.pathname.endsWith('/summary'))?.searchParams.getAll('project'),
    ).toEqual(['prj_01JABCDEFGHJKMNPQRSTVWXYZ0', 'prj_01JABCDEFGHJKMNPQRSTVWXYZ1']),
  );
  expect(
    await screen.findByRole('button', { name: 'Remove Project Operations' }),
  ).toHaveTextContent('Project · Operations');
  await user.click(screen.getByRole('button', { name: 'Reset' }));
  await waitFor(() => expect(router.state.location.search).toEqual({ project: 'operations' }));
});

test('all three API routes serialize repeated filters as individual query parameters', async () => {
  const projects = ['prj_01JABCDEFGHJKMNPQRSTVWXYZ0', 'prj_01JABCDEFGHJKMNPQRSTVWXYZ1'];
  const { requests } = openPage(
    path + '&view=costs&project=' + projects.join('&project=') + '&model=a%2Bb&model=x%2Cy',
  );
  await screen.findByRole('table', { name: 'Cost by runner' });
  for (const endpoint of ['summary', 'series', 'breakdown']) {
    const url = requests.find(
      (u) =>
        u.pathname.endsWith('/' + endpoint) &&
        (endpoint !== 'breakdown' || u.searchParams.get('by') === 'runner_group'),
    )!;
    expect(url.searchParams.getAll('project')).toEqual(projects);
    expect(url.searchParams.getAll('model')).toEqual(['a+b', 'x,y']);
  }
});
test('owner without execution read scope cannot open analytics', async () => {
  const { requests } = openPage(path, 'owner', null, ['runner:read']);
  await screen.findByText('Members & Invitations');
  expect(screen.queryByRole('tab', { name: 'Analytics' })).toBeNull();
  expect(requests).toHaveLength(0);
});

test('a fresh link resolves filter names and accessible labels even without activity', async () => {
  const project = 'prj_01JABCDEFGHJKMNPQRSTVWXYZ1';
  const runbook = 'rb_01JABCDEFGHJKMNPQRSTVWXYZ1';
  const deleted = 'rb_01JABCDEFGHJKMNPQRSTVWXYZ2';
  const group = 'rg_01JABCDEFGHJKMNPQRSTVWXYZ1';
  openPage(
    path +
      '&project=' +
      project +
      '&runbook=' +
      runbook +
      '&runbook=' +
      deleted +
      '&runner_group=' +
      group +
      '&agent=agent_1&model=balanced',
  );
  server.use(
    http.get('*/v1/orgs/:org/projects', () =>
      HttpResponse.json({ items: [{ ...fixtureProject, id: project, title: 'Data team' }] }),
    ),
    http.get('*/v1/orgs/:org/runner', () =>
      HttpResponse.json({
        ...fixtureStatus,
        groups: [{ ...fixtureStatus.groups[0], id: group, name: 'West coast' }],
      }),
    ),
    http.get('*/v1/projects/:project/runbooks', () =>
      HttpResponse.json({
        items: [{ runbook_id: runbook, title: 'Check errors', slug: 'check-errors' }],
      }),
    ),
    http.get('*/v1/runners/:install/proxy/runner/v1/projects/:project/agents', () =>
      HttpResponse.json({ items: [{ id: 'agent_1', name: 'Investigator' }] }),
    ),
    http.get('*/v1/orgs/:org/analytics/summary', () =>
      HttpResponse.json({ current: { ...metrics, runs: 0, total_usd: 0 }, previous: metrics }),
    ),
    http.get('*/v1/orgs/:org/analytics/breakdown', () =>
      HttpResponse.json({ items: [], truncated: false }),
    ),
  );
  await screen.findByText('No activity in this period');
  for (const [field, name] of [
    ['Project', 'Data team'],
    ['Runbook', 'Check errors'],
    ['Runbook', deleted],
    ['Runner', 'Runbook Runner'],
    ['Agent', 'Investigator'],
    ['Model', 'balanced'],
  ]) {
    expect(
      await screen.findByRole('button', { name: 'Remove ' + field + ' ' + name }),
    ).toHaveTextContent(field + ' · ' + name);
  }
});

test('can resolve a known agent from history without runner read access', async () => {
  openPage(path + '&from=2020-01-01&to=2020-01-02&agent=agent_2', 'admin', null, [
    'executions:read',
  ]);
  server.use(
    http.get('*/v1/orgs/:org/analytics/breakdown', ({ request }) => {
      const q = new URL(request.url).searchParams;
      return HttpResponse.json({
        by: 'agent',
        truncated: false,
        items:
          q.get('by') === 'agent' && q.get('from') === dateRange(30).from
            ? [{ key: 'agent_2', label: 'Night shift' }]
            : [],
      });
    }),
  );
  expect(await screen.findByRole('button', { name: 'Remove Agent Night shift' })).toBeVisible();
});

test('start sources and statuses use display labels but keep API values', async () => {
  const user = userEvent.setup();
  const { requests } = openPage(path);
  await screen.findByText('Runs by outcome');
  await user.click(screen.getByRole('button', { name: 'Add filter' }));
  const options = within(screen.getByRole('dialog'));
  expect(options.getByRole('option', { name: 'Started by' })).toHaveValue('start_kind');
  fireEvent.change(options.getByLabelText('Filter by'), { target: { value: 'start_kind' } });
  for (const label of [
    'Schedule',
    'Webhook',
    'Another runbook',
    'Person',
    'Agent',
    'API token',
    'Other',
  ]) {
    expect(options.getByRole('button', { name: label })).toBeVisible();
  }
  await user.click(options.getByRole('button', { name: 'Another runbook' }));
  expect(
    await screen.findByRole('button', { name: 'Remove Started by Another runbook' }),
  ).toHaveTextContent('Started by · Another runbook');
  await user.click(screen.getByRole('button', { name: 'Add filter' }));
  const status = within(screen.getByRole('dialog'));
  fireEvent.change(status.getByLabelText('Filter by'), { target: { value: 'status' } });
  for (const label of [
    'Queued',
    'Running',
    'Waiting',
    'Paused',
    'Succeeded',
    'Failed',
    'Cancelled',
  ]) {
    expect(status.getByRole('button', { name: label })).toBeVisible();
  }
  await user.click(status.getByRole('button', { name: 'Cancelled' }));
  expect(await screen.findByRole('button', { name: 'Remove Status Cancelled' })).toHaveTextContent(
    'Status · Cancelled',
  );
  await waitFor(() =>
    expect(
      requests.some(
        (u) =>
          u.searchParams.get('start_kind') === 'call' &&
          u.searchParams.get('status') === 'cancelled',
      ),
    ).toBe(true),
  );
});

test.each([path + '&', '/runner/native/costs?project=operations&'])(
  'switches between fixed dates and rolling bookmarks on %s',
  async (base) => {
    const { router, requests } = openPage(base + 'from=2025-01-01&to=2025-01-31&status=failed');
    const select = await screen.findByLabelText('Date range');
    expect(select).toHaveValue('custom');
    fireEvent.change(select, { target: { value: '7' } });
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ range: 7, status: ['failed'] }),
    );
    const params = new URLSearchParams(router.state.location.searchStr);
    expect(params.get('range')).toBe('7');
    expect(params.has('from')).toBe(false);
    expect(params.has('to')).toBe(false);
    await waitFor(() =>
      expect(
        requests.some(
          (u) => u.pathname.endsWith('/series') && u.searchParams.get('from') === dateRange(7).from,
        ),
      ).toBe(true),
    );
    expect(requests.every((u) => !u.searchParams.has('range'))).toBe(true);
    fireEvent.change(screen.getByLabelText('Date range'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-02-01' } });
    fireEvent.change(screen.getByLabelText('To'), { target: { value: '2026-03-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ from: '2026-02-01', to: '2026-03-01' }),
    );
    expect(router.state.location.search).not.toHaveProperty('range');
  },
);

test('Reliability distinguishes steps with the same name in both tables and exports', async () => {
  const user = userEvent.setup();
  const download = vi.spyOn(csv, 'downloadCsv').mockImplementation(() => {});
  openPage();
  await screen.findByText('Runs by outcome');
  server.use(
    http.get('*/v1/orgs/:org/analytics/breakdown', () =>
      HttpResponse.json({
        by: 'step',
        truncated: false,
        items: ['Deploy', 'Rollback'].map((runbook_label, i) => ({
          ...metrics,
          key: 'rb_' + i + '/step1',
          label: 'step1',
          runbook_id: 'rb_' + i,
          runbook_label,
          step_failures: 2,
          step_runs: 4,
          attempts: 5,
        })),
      }),
    ),
  );
  await user.click(screen.getByRole('tab', { name: 'Reliability' }));
  for (const name of ['Step failures', 'Longest approval waits']) {
    const table = within(await screen.findByRole('table', { name }));
    const [header, ...rows] = table.getAllByRole('row');
    expect(within(header!).getAllByRole('columnheader')[1]).toHaveTextContent('Runbook');
    const pairs = rows.map((row) =>
      within(row)
        .getAllByRole('cell')
        .slice(0, 2)
        .map((cell) => cell.textContent),
    );
    expect(pairs).toEqual([
      ['step1', 'Deploy'],
      ['step1', 'Rollback'],
    ]);
  }
  for (const button of screen.getAllByRole('button', { name: /Export CSV/ })) {
    await user.click(button);
  }
  expect(download).toHaveBeenCalledTimes(2);
  expect(download.mock.calls[1]![1]).toContain('Median wait (ms)');
  for (const [, headers, rows] of download.mock.calls) {
    expect(headers.slice(0, 2)).toEqual(['Step', 'Runbook']);
    expect(rows.map((row) => row.slice(0, 2))).toEqual([
      ['step1', 'Deploy'],
      ['step1', 'Rollback'],
    ]);
  }
});

test.each([
  [null, false],
  ['2026-03-07', false],
  ['2026-02-08', false],
  ['2026-02-07', true],
  ['2026-02-06', true],
] as const)('overview requires full prior coverage since %s', async (since, complete) => {
  openPage(path + '&from=2026-03-09&to=2026-04-07');
  server.use(
    http.get('*/v1/orgs/:org/analytics/summary', () =>
      HttpResponse.json({
        from: '2026-03-09',
        to: '2026-04-07',
        tz: 'America/Los_Angeles',
        data_since: since,
        current: metrics,
        previous: { ...metrics, runs: 0 },
      }),
    ),
  );
  await screen.findByText('Runs by outcome');
  if (complete) expect(screen.getByText('Previous 0')).toBeVisible();
  else {
    expect(screen.getAllByText('No prior data')).toHaveLength(5);
    expect(screen.queryByText(/^Previous /)).toBeNull();
  }
});

test.each([
  [0, 0, false],
  [1, 1, false],
  [1, 0, true],
] as const)(
  'compute note for total %s and compute %s ignores previous spend',
  async (total, compute, show) => {
    openPage(path + '&status=failed');
    server.use(
      http.get('*/v1/orgs/:org/analytics/summary', () =>
        HttpResponse.json({
          current: { ...metrics, total_usd: total, compute_usd: compute },
          previous: { ...metrics, compute_usd: 2 },
        }),
      ),
    );
    await screen.findByText('Runs by outcome');
    expect(Boolean(screen.queryByText(/No compute cost was recorded in this period/))).toBe(show);
    expect(screen.queryByText(/until compute rates are set/i)).toBeNull();
  },
);

test('CSV headers identify raw money, duration and fraction values in tables and charts', async () => {
  const download = vi.spyOn(csv, 'downloadCsv').mockImplementation(() => {});
  const user = userEvent.setup();
  openPage(path + '&view=runbooks&from=2026-12-01&to=2026-12-01');
  await screen.findByRole('table', { name: 'Runs by runbook' });
  await user.click(screen.getByRole('button', { name: /Export CSV/ }));
  const [, headers, rows] = download.mock.calls[0]!;
  expect(headers).toContain('P95 time (ms)');
  expect(rows[0]![headers.indexOf('Success (fraction)')]).toBe(0.9);
  expect(rows[0]![headers.indexOf('Median time (ms)')]).toBe(2000);
  expect(rows[0]![headers.indexOf('Per run (USD)')]).toBe(0.125);
  await user.click(screen.getByRole('tab', { name: 'Costs' }));
  await screen.findByRole('table', { name: 'Cost by runner' });
  await user.click(await screen.findByText('Show data'));
  await screen.findByRole('table', { name: 'Cost over time' });
  for (const button of screen.getAllByRole('button', { name: /Export CSV/ }))
    await user.click(button);
  expect(download.mock.calls[1]).toEqual([
    'Cost over time',
    ['Date', 'Runbook Runner (USD)'],
    [['2026-12-01', 1.25]],
  ]);
  expect(download.mock.calls[2]![2][0]![0]).toBe('Runbook Runner');
  expect(download.mock.calls[2]![1]).toEqual(
    expect.arrayContaining(['Share (fraction)', 'Cost (USD)', 'Compute (USD)']),
  );
});

test('uses the report and workspace catalogs before looking up any filter labels', async () => {
  const book = 'rb_01JABCDEFGHJKMNPQRSTVWXYZ1';
  const { requests } = openPage(path + '&view=runbooks&runbook=' + book + '&agent=agent_1');
  const extra = vi.fn();
  server.use(
    http.get('*/v1/runbooks/:rb', () => {
      extra();
      return new HttpResponse(null, { status: 404 });
    }),
    http.get('*/v1/orgs/:org/analytics/breakdown', async ({ request }) => {
      const url = new URL(request.url);
      requests.push(url);
      await delay(25);
      return HttpResponse.json({
        by: url.searchParams.get('by'),
        items: [{ ...metrics, key: book, label: 'Check logs' }],
      });
    }),
    http.get('*/v1/runners/:install/proxy/runner/v1/projects/:project/agents', () =>
      HttpResponse.json({ items: [{ id: 'agent_1', name: 'Investigator' }] }),
    ),
  );
  await screen.findByRole('button', { name: 'Remove Agent Investigator' });
  await screen.findByRole('button', { name: 'Remove Runbook Check logs' });
  expect(extra).not.toHaveBeenCalled();
  expect(requests.map((url) => url.searchParams.get('by'))).toEqual([null, 'runbook']);
});

test('loads recent names once per dimension after the reports and reuses them across links', async () => {
  const { router, requests } = openPage(path + '&agent=agent_1&agent=agent_2', 'admin', null, [
    'executions:read',
  ]);
  server.use(
    http.get('*/v1/orgs/:org/analytics/breakdown', ({ request }) => {
      requests.push(new URL(request.url));
      return HttpResponse.json({
        by: 'agent',
        items: [1, 2, 3].map((id) => ({ key: 'agent_' + id, label: 'Helper ' + id })),
      });
    }),
  );
  await screen.findByRole('button', { name: 'Remove Agent Helper 2' });
  expect(requests.map((url) => url.pathname.split('/').at(-1))).toEqual([
    'summary',
    'series',
    'breakdown',
  ]);
  expect(requests.at(-1)!.searchParams.get('from')).toBe(dateRange(30).from);
  await router.navigate({ to: '/settings/organization', search: { tab: 'members' } });
  await screen.findByText('Members & Invitations');
  await router.navigate({
    to: '/settings/organization',
    search: { tab: 'analytics', agent: ['agent_3'] },
  });
  await screen.findByText('Runs by outcome');
  expect(await screen.findByRole('button', { name: 'Remove Agent Helper 3' })).toBeVisible();
  expect(requests.filter((url) => url.searchParams.get('by') === 'agent')).toHaveLength(1);
});

test.each(['overview', 'costs'])('changes %s to monthly buckets', async (view) => {
  const { requests } = openPage(path + '&view=' + view);
  fireEvent.change(await screen.findByLabelText('Group by'), { target: { value: 'month' } });
  await waitFor(() =>
    expect(requests.some((u) => u.searchParams.get('bucket') === 'month')).toBe(true),
  );
});

test('opens the filtered report membership only on demand and marks deleted runs', async () => {
  const user = userEvent.setup();
  const { router } = openPage(path + '&view=runbooks');
  const seen: URL[] = [];
  server.use(
    http.get('*/v1/orgs/:org/analytics/runs', ({ request }) => {
      seen.push(new URL(request.url));
      return HttpResponse.json({
        total: 2,
        deleted: 1,
        untied_usd: 1.5,
        items: [
          {
            id: 'exe_one',
            title: 'Deploy east',
            slack_feedback: { up: 2, down: 1 },
            runbook_title: 'Operations',
            started_at_ms: 1600000000000,
            status: 'failed',
            deleted: false,
          },
          { id: 'exe_two', status: 'succeeded', deleted: true },
        ],
      });
    }),
  );
  const table = await screen.findByRole('table', { name: 'Runs by runbook' });
  expect(seen).toHaveLength(0);
  await user.click(within(table).getByRole('button', { name: 'Operations' }));
  expect(await screen.findByText('Deleted run')).toBeVisible();
  expect(screen.getByText('Slack feedback · 2 helpful · 1 unhelpful')).toBeVisible();
  expect(screen.getByRole('link', { name: 'Deploy east' })).toHaveAttribute('href', '/x/exe_one');
  expect(seen[0]?.searchParams.get('by')).toBe('runbook');
  expect(seen[0]?.searchParams.get('key')).toBe(PROJECT);
  expect(screen.getByText(/2 matching runs/)).toHaveTextContent(/1 of these was deleted/);
  expect(screen.getByText(/2 matching runs/)).toHaveTextContent('$1.50');
  expect(router.state.location.search).toHaveProperty('matching');
  router.history.back();
  await waitFor(() => expect(screen.queryByText('Matching runs')).not.toBeInTheDocument());
});

test('explains Slack refusals and selects a time zone from search results', async () => {
  const user = userEvent.setup();
  openPage();
  server.use(
    http.get('*/v1/orgs/:org/analytics/delivery', () =>
      HttpResponse.json({
        channel: 'C12345678',
        cadence: 'weekly',
        tz: 'UTC',
        alert: true,
        multiplier: 2,
        minimum_usd: 10,
        last_error: 'not_in_channel',
        failed_at_ms: 2000,
        sent_at_ms: 1000,
      }),
    ),
  );
  await user.click(await screen.findByRole('button', { name: 'Slack cost reports' }));
  expect(await screen.findByText(/Last message failed/)).toHaveTextContent('invite the app');
  await user.click(screen.getByRole('button', { name: 'Report time zone' }));
  await user.type(screen.getByRole('searchbox', { name: 'Search time zones' }), 'Los_Angeles');
  await user.click(screen.getByRole('button', { name: 'America/Los_Angeles' }));
  expect(screen.getByRole('button', { name: 'Report time zone' })).toHaveTextContent(
    'America/Los_Angeles',
  );
});

test('shows assistant costs without assigning them to a project or a run', async () => {
  openPage(path + '&view=costs&split=project');
  server.use(
    http.get('*/v1/orgs/:org/analytics/breakdown', () =>
      HttpResponse.json({
        by: 'project',
        truncated: false,
        items: [
          {
            ...metrics,
            key: '',
            label: '',
            runs: 0,
            assistant_usd: 0.34,
            summaries_usd: 0.12,
            total_usd: 0.46,
            model_usd: 0,
            share: 1,
          },
        ],
      }),
    ),
  );
  const table = await screen.findByRole('table', { name: 'Cost by project' });
  expect(within(table).getByText('No project')).toBeVisible();
  expect(within(table).getByText('Assistant')).toBeInTheDocument();
  expect(within(table).getByText('Summaries')).toBeInTheDocument();
  for (const cost of ['$0.34', '$0.12', '$0.46'])
    expect(within(table).getByText(cost)).toBeInTheDocument();
  expect(within(table).queryByRole('button', { name: 'No project' })).toBeNull();
});

test('summarizes the chosen filters and drops the summary when they change', async () => {
  const asked: unknown[] = [];
  const { router } = openPage(path + '&range=7&project=' + PROJECT);
  server.use(
    http.get('*/v1/orgs/:org/assistant', () =>
      HttpResponse.json({ enabled: false, model: null, summaries: { enabled: true, model: 'm' } }),
    ),
    http.get('*/v1/orgs/:org/summaries', ({ request }) => {
      const query = new URL(request.url).searchParams;
      expect(query.get('kind')).toBe('analytics');
      expect(query.getAll('project')).toEqual([PROJECT]);
      return HttpResponse.json({ status: 404 }, { status: 404 });
    }),
    http.post('*/v1/orgs/:org/summaries', async ({ request }) => {
      asked.push(await request.json());
      return HttpResponse.json({
        text: 'Costs doubled.',
        created_at_ms: Date.now(),
        expires_at_ms: Date.now() + 900_000,
        cached: false,
        model: 'm',
        cost_usd: 0,
        truncated: false,
      });
    }),
  );
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Summarize' }));
  expect(await screen.findByText('Costs doubled.')).toBeVisible();
  expect(asked).toEqual([
    {
      refresh: false,
      subject: {
        kind: 'analytics',
        filters: {
          ...dateRange(7),
          project: [PROJECT],
          tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
      },
    },
  ]);
  // The view is not part of the subject. The period is.
  await user.click(screen.getByRole('tab', { name: 'Costs' }));
  expect(screen.getByText('Costs doubled.')).toBeVisible();
  await user.selectOptions(screen.getByLabelText('Date range'), '30');
  expect(router.state.location.search).toMatchObject({ range: 30 });
  expect(screen.queryByText('Costs doubled.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Summarize' })).toBeVisible();
});
