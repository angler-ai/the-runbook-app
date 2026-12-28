import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse, delay } from 'msw';
import { afterEach, expect, test, vi } from 'vitest';
import { TestRouter } from '../../test/router';
import { server } from '../../test/msw/server';
import { expectNoAxeViolations } from '../../test/axe';
import * as csv from '../analytics/csv';
import { MetricsTab } from './MetricsTab';
import type { Metric } from './api';

const path = '*/v1/projects/prj_1/runbooks/rb_1/metrics';
const date = '2026-03-01';
const point = { date, count: 2, avg: -3, min: -5, max: -1 };
const latest = { value: -1, at_ms: 123, execution_id: 'exe_a' };
const metric: Metric = {
  key: 'opaque+&',
  step_id: 'check',
  output: 'delta',
  title: 'Change',
  type: 'number',
  unit: 'kg',
  options: null,
  count: 4,
  latest,
  points: [point, { ...point, date: '2026-03-02' }],
};
function openTab(metrics: Metric[], monthly = false) {
  server.use(
    http.get(path, () => HttpResponse.json({ bucket: monthly ? 'month' : 'day', metrics })),
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <TestRouter>
        <main>
          <MetricsTab
            project="prj_1"
            runbook="rb_1"
            search={{
              from: monthly ? '2026-03-03' : date,
              to: '2026-03-05',
              tz: 'UTC',
              bucket: monthly ? 'month' : 'day',
              versions: '1,2',
              status: 'failed',
            }}
            onChange={() => {}}
          />
        </main>
      </TestRouter>
    </QueryClientProvider>,
  );
  return userEvent.setup();
}
afterEach(() => {
  vi.restoreAllMocks();
});

test('distinguishes steps, draws the average and band, and exports exact daily values', async () => {
  const download = vi.spyOn(csv, 'downloadCsv').mockImplementation(() => {});
  const user = openTab([
    metric,
    {
      ...metric,
      key: 'duration',
      type: 'duration',
      unit: null,
      step_id: 'wait',
      latest: { ...latest, value: 350 },
      points: [
        { ...point, avg: 350, min: 200, max: 500 },
        { ...point, date: '2026-03-02', avg: 350, min: 200, max: 500 },
      ],
    },
  ]);
  const number = await screen.findByRole('region', { name: /Change.*check\.delta/ });
  const duration = screen.getByRole('region', { name: /Change.*wait\.delta/ });
  for (const card of [number, duration]) {
    expect(card.querySelector('svg polyline')).toBeTruthy();
    expect(card.querySelector('svg polygon')).toBeTruthy();
  }
  expect(number).toHaveTextContent('Latest -1 kg');
  expect(within(number).getByRole('heading')).toHaveTextContent(/^Change$/);
  expect(within(duration).getByRole('heading')).toHaveTextContent(/^Change$/);
  expect(within(duration).getByText('wait.delta')).toBeVisible();
  expect(duration).toHaveTextContent('Latest <1s');
  expect(
    within(duration).getByRole('button', { name: /03-01.*Average <1s.*Minimum <1s.*Maximum <1s/ }),
  ).toBeVisible();
  await user.click(within(number).getByText('Show data'));
  expect(await within(number).findByRole('table')).toHaveTextContent('-5');
  await user.click(within(number).getByRole('button', { name: 'Export CSV' }));
  expect(download).toHaveBeenCalledWith(
    expect.stringContaining('check.delta'),
    ['Date', 'Count', 'Average (kg)', 'Minimum (kg)', 'Maximum (kg)'],
    [
      [date, 2, -3, -5, -1],
      ['2026-03-02', 2, -3, -5, -1],
    ],
  );
  await expectNoAxeViolations(screen.getByRole('main'));
});

test('keeps flat, single and sparse integer series visible without connecting missing days', async () => {
  openTab([
    { ...metric, type: 'integer', points: [point, { ...point, date: '2026-03-03' }] },
    {
      ...metric,
      key: 'flat',
      type: 'integer',
      unit: null,
      count: 1,
      points: [{ date, count: 1, avg: -1, min: -1, max: -1 }],
    },
  ]);
  const cards = await screen.findAllByRole('region', { name: /Change/ });
  expect(cards).toHaveLength(2);
  expect(cards[0]!.querySelectorAll('circle')).toHaveLength(2);
  expect(cards[0]!.querySelector('polyline,polygon')).toBeNull();
  const dot = cards[1]!.querySelector('circle')!;
  expect(parseFloat(dot.getAttribute('cy')!)).toBeCloseTo(50);
});
test('uses a fixed percent axis and weights the range by observations', async () => {
  openTab([
    {
      ...metric,
      type: 'boolean',
      unit: null,
      latest: { ...latest, value: false },
      count: 10,
      points: [
        { date, count: 2, true_count: 1 },
        { date: '2026-03-02', count: 8, true_count: 0 },
      ],
    },
  ]);
  const card = await screen.findByRole('region', { name: /Change/ });
  expect(card).toHaveTextContent('10% true');
  expect(within(card).getByText('100%')).toBeVisible();
  expect(within(card).getByText('0%')).toBeVisible();
  expect(within(card).getByRole('button', { name: /03-01.*50%/ })).toBeVisible();
  expect(within(card).getByRole('button', { name: /03-02.* 0%/ })).toBeVisible();
});
test('stacks top options and Other while retaining all 50 options in the table and CSV', async () => {
  const options = Array.from({ length: 50 }, (_, i) => 'option' + i);
  const download = vi.spyOn(csv, 'downloadCsv').mockImplementation(() => {});
  const user = openTab([
    {
      ...metric,
      type: 'enum',
      unit: null,
      latest: { ...latest, value: 'option49' },
      count: 51,
      options,
      points: [
        {
          date,
          count: 51,
          options: Object.fromEntries(options.map((name, i) => [name, i === 49 ? 2 : 1])),
        },
      ],
    },
  ]);
  const card = await screen.findByRole('region', { name: /Change/ });
  expect(card.querySelectorAll('svg g rect')).toHaveLength(6);
  expect(within(card).getByRole('button', { name: /option49 2.*Other 45/ })).toBeVisible();
  await user.click(within(card).getByText('Show data'));
  const table = await within(card).findByRole('table');
  for (const name of options) expect(table).toHaveTextContent(name);
  await user.click(within(card).getByRole('button', { name: 'Export CSV' }));
  expect(download.mock.calls[0]![1]).toEqual(['Date', 'Count', ...options]);
});

test('arrows skip gaps and Enter opens paginated values with the same filters and run links', async () => {
  const requests: URLSearchParams[] = [];
  server.use(
    http.get(path + '/values', ({ request }) => {
      const params = new URL(request.url).searchParams;
      requests.push(params);
      const more = params.has('before');
      return HttpResponse.json({
        values: [
          {
            ...latest,
            execution_id: more ? 'exe_b' : 'exe_a',
            step_run_id: more ? 'sr_2' : 'sr_1',
            version: 2,
          },
        ],
        next: more ? null : 'next+page',
      });
    }),
  );
  const user = openTab([{ ...metric, points: [point, { ...point, date: '2026-03-04' }] }]);
  const first = await screen.findByRole('button', { name: /03-01/ });
  first.focus();
  await user.keyboard('{ArrowRight}');
  expect(screen.getByRole('button', { name: /03-04/ })).toHaveFocus();
  await user.keyboard('{Enter}');
  const dialog = within(await screen.findByRole('dialog'));
  expect(await dialog.findByRole('link', { name: /exe_a/ })).toHaveAttribute('href', '/x/exe_a');
  expect(dialog.getByText('-1 kg')).toBeVisible();
  expect(Object.fromEntries(requests[0]!)).toMatchObject({
    date: '2026-03-04',
    key: metric.key,
    bucket: 'day',
    tz: 'UTC',
    status: 'failed',
  });
  expect(requests[0]!.getAll('version')).toEqual(['1', '2']);
  await user.click(dialog.getByRole('button', { name: 'Load more' }));
  expect(await dialog.findByRole('link', { name: /exe_b/ })).toBeVisible();
  expect(Object.fromEntries(requests[1]!)).toMatchObject({
    before: 'next+page',
    from: date,
    to: '2026-03-05',
  });
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.getByRole('button', { name: /03-04/ })).toHaveFocus(), {
    timeout: 500,
  });
});
test('bounds a monthly values read by both selected dates and handles denial', async () => {
  let params: URLSearchParams | undefined;
  server.use(
    http.get(path + '/values', ({ request }) => {
      params = new URL(request.url).searchParams;
      return new HttpResponse(null, { status: 403 });
    }),
  );
  const user = openTab([{ ...metric, points: [point] }], true);
  await user.click(await screen.findByRole('button', { name: /03-01/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/access/);
  expect(Object.fromEntries(params!)).toMatchObject({
    bucket: 'month',
    date: '2026-03-01',
    from: '2026-03-03',
    to: '2026-03-05',
  });
});
test('keeps a marked output with no values visible', async () => {
  openTab([{ ...metric, points: [], count: 0, latest: null }]);
  expect(await screen.findByRole('region', { name: /Change/ })).toHaveTextContent(/No values/);
  expect(screen.queryByText(/Latest/)).toBeNull();
});
test.each([403, 500])('shows loading then safe feedback for HTTP %i', async (status) => {
  openTab([]);
  server.use(
    http.get(path, async () => {
      await delay(120);
      return HttpResponse.json({ detail: 'private' }, { status });
    }),
  );
  expect(await screen.findByText('Loading metrics…')).toBeVisible();
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent(status === 403 ? /access/ : /Could not load metrics/);
  expect(alert).not.toHaveTextContent('private');
});

test('weights the average by value count and keeps precise individual values in the dialog', async () => {
  const user = openTab([
    {
      ...metric,
      points: [
        { date, count: 1, avg: 1, min: 1, max: 1 },
        { date: '2026-03-02', count: 3, avg: 3, min: 2, max: 4 },
      ],
    },
  ]);
  server.use(
    http.get(path + '/values', () =>
      HttpResponse.json({
        values: [{ ...latest, value: 1234567, version: 1, step_run_id: 'sr_a' }],
        next: null,
      }),
    ),
  );
  const card = await screen.findByRole('region', { name: /Change/ });
  expect(card).toHaveTextContent('Average 2.5 kg');
  await user.click(within(card).getByText('Show data'));
  await user.click(await within(await screen.findByRole('table')).findByText(date));
  const dialog = within(await screen.findByRole('dialog'));
  expect(await dialog.findByText('1,234,567 kg')).toBeVisible();
});

test('formats duration statistics and individual values but exports milliseconds', async () => {
  const download = vi.spyOn(csv, 'downloadCsv').mockImplementation(() => {});
  const user = openTab([
    {
      ...metric,
      type: 'duration',
      unit: null,
      count: 3000,
      latest: { ...latest, value: 72000 },
      points: [{ date, count: 3000, avg: 72000, min: 0, max: 176400000 }],
    },
  ]);
  server.use(
    http.get(path + '/values', () =>
      HttpResponse.json({
        values: [{ ...latest, value: 72000, version: 2, step_run_id: 'sr_a' }],
        next: null,
      }),
    ),
  );
  const card = within(await screen.findByRole('region', { name: /Change/ }));
  expect(card.getByText('Average 1m 12s')).toBeVisible();
  expect(card.getByText('Latest 1m 12s')).toBeVisible();
  expect(card.getByText('0s')).toBeVisible();
  expect(card.getByText('2d 1h')).toBeVisible();
  const button = card.getByRole('button', { name: /03-01/ });
  await user.hover(button);
  expect(card.getByRole('tooltip')).toHaveTextContent(/Average 1m 12s.*Minimum 0s.*Maximum 2d 1h/);
  await user.click(card.getByText('Show data'));
  const table = within(await card.findByRole('table'));
  for (const value of ['0s', '1m 12s', '2d 1h']) expect(table.getByText(value)).toBeVisible();
  await user.click(card.getByRole('button', { name: 'Export CSV' }));
  expect(download).toHaveBeenCalledWith(
    expect.any(String),
    ['Date', 'Count', 'Average (ms)', 'Minimum (ms)', 'Maximum (ms)'],
    [[date, 3000, 72000, 0, 176400000]],
  );
  await user.click(button);
  expect(await within(await screen.findByRole('dialog')).findByText('1m 12s')).toBeVisible();
});

test('puts the unit on measurements and headers and preserves percent spacing', async () => {
  const download = vi.spyOn(csv, 'downloadCsv').mockImplementation(() => {});
  const user = openTab([
    {
      ...metric,
      unit: '%',
      count: 2,
      latest: { ...latest, value: 4.2 },
      points: [{ date, count: 2, avg: 4.2, min: 4, max: 4.4 }],
    },
  ]);
  const card = within(await screen.findByRole('region', { name: /Change/ }));
  expect(card.getByText('Latest 4.2%')).toBeVisible();
  expect(card.getByText('Average 4.2%')).toBeVisible();
  expect(card.getByText('4.4%')).toBeVisible();
  expect(
    card.getByRole('button', { name: /Average 4.2%.*Minimum 4%.*Maximum 4.4%/ }),
  ).toBeVisible();
  await user.click(card.getByText('Show data'));
  const table = within(await card.findByRole('table'));
  expect(table.getByRole('columnheader', { name: 'Average (%)' })).toBeVisible();
  expect(table.getByText('4.2%')).toBeVisible();
  await user.click(card.getByRole('button', { name: 'Export CSV' }));
  expect(download.mock.calls[0]![1]).toContain('Average (%)');
});

test('distinguishes units and types in accessible names even for the same step and title', async () => {
  const user = openTab([
    metric,
    { ...metric, key: 'two', unit: 'lb' },
    { ...metric, key: 'three', type: 'integer' },
  ]);
  server.use(http.get(path + '/values', () => HttpResponse.json({ values: [], next: null })));
  const cards = await screen.findAllByRole('region', { name: /Change.*check\.delta/ });
  expect(cards).toHaveLength(3);
  const names = [
    /Change.*check\.delta.*number/,
    /Change.*check\.delta.*lb/,
    /Change.*check\.delta.*integer/,
  ];
  for (const [index, card] of cards.entries()) {
    const name = names[index]!;
    expect(card).toHaveAccessibleName(name);
    expect(within(card).getByRole('heading')).toHaveTextContent(/^Change$/);
    expect(within(card).getByRole('group', { name })).toBeVisible();
    await user.click(within(card).getByText('Show data'));
    const table = await within(card).findByRole('table');
    expect(table).toHaveAccessibleName(name);
    await user.click(within(table).getByText(date));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveAccessibleName(name);
    expect(within(dialog).getByRole('heading')).toHaveTextContent(/^Change$/);
    await user.keyboard('{Escape}');
  }
});

test('last 24 hours plots 144 observations by time with sparse ticks and keyboard access', async () => {
  const end = Date.parse('2026-03-02T00:00Z');
  const points = Array.from({ length: 144 }, (_, i) => ({
    date,
    count: 1,
    run: {
      at_ms: end - (144 - i) * 600000,
      value: i,
      execution_id: 'exe_' + i,
      step_run_id: 'sr_' + i,
      version: 1,
    },
  }));
  let url: URL | undefined;
  server.use(
    http.get(path, ({ request }) => {
      url = new URL(request.url);
      return HttpResponse.json({
        bucket: 'run',
        end_ms: end,
        metrics: [{ ...metric, count: 144, points }],
      });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TestRouter>
        <main>
          <MetricsTab
            project="prj_1"
            runbook="rb_1"
            search={{ range: '24h', tz: 'UTC' }}
            onChange={() => {}}
          />
        </main>
      </TestRouter>
    </QueryClientProvider>,
  );
  const card = await screen.findByRole('region', { name: /Change/ });
  expect(url!.searchParams.get('bucket')).toBe('run');
  expect(url!.searchParams.has('from')).toBe(false);
  const dots = card.querySelectorAll('circle');
  expect(dots).toHaveLength(144);
  expect(parseFloat(dots[72]!.getAttribute('cx')!)).toBeCloseTo(50);
  expect(within(card).getAllByText(/^\d\d:\d\d$/)).toHaveLength(5);
  const user = userEvent.setup();
  const buttons = within(card).getAllByRole('button');
  buttons[0]!.focus();
  await user.keyboard('{ArrowRight}');
  expect(buttons[1]).toHaveFocus();
  expect(within(card).getByRole('tooltip')).toHaveTextContent('1 kg');
  await user.click(within(card).getByText('Show data'));
  expect(await within(card).findByRole('table')).toHaveTextContent('exe_0');
});
