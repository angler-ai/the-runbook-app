import { expect, test, vi } from 'vitest';
import { defaultParseSearch, defaultStringifySearch } from '@tanstack/react-router';
import { validateAnalyticsSearch, dateRange, analyticsFilters } from './filters';
import { toCsv } from './csv';
import { money } from './format';

test('round trips all filters through the router', () => {
  const search = {
    from: '2026-11-01',
    to: '2026-11-30',
    project: ['prj_01JABCDEFGHJKMNPQRSTVWXYZ0', 'prj_01JABCDEFGHJKMNPQRSTVWXYZ1'],
    runbook: ['rb_01JABCDEFGHJKMNPQRSTVWXYZ0'],
    runner_group: ['rg_01JABCDEFGHJKMNPQRSTVWXYZ0'],
    agent: ['agent'],
    model: ['a+b', 'x,y'],
    status: ['succeeded', 'failed'],
    start_kind: ['agent', 'person'],
    bucket: 'month',
    split: 'model',
    view: 'costs',
  };
  expect(validateAnalyticsSearch(defaultParseSearch(defaultStringifySearch(search)))).toEqual(
    search,
  );
});
test('rejects invalid dates, enums and malformed arrays', () => {
  for (const from of ['2026-02-30', '2027-01-02', '2020-01-01', 'no']) {
    expect(
      validateAnalyticsSearch({
        from,
        to: '2026-12-31',
        status: 'evil',
        start_kind: 'none',
        project: [42],
        bucket: 'year',
        split: 'bad',
        view: 'bad',
      }),
    ).toEqual({});
  }
  expect(validateAnalyticsSearch({ status: 'failed' })).toEqual({ status: ['failed'] });
});
test('presets count inclusive local calendar days across DST and year boundaries', () => {
  expect(dateRange(30, new Date(2026, 10, 3))).toEqual({ from: '2026-10-05', to: '2026-11-03' });
  expect(dateRange('last', new Date(2026, 0, 1))).toEqual({ from: '2025-12-01', to: '2025-12-31' });
});
test('CSV escapes quotes, commas, line breaks, dangerous headers and cells but preserves numbers', () => {
  expect(
    toCsv(
      ['=Title', 'Value'],
      [
        ['=HYPERLINK("x,y")', -1],
        ['two\nlines', null],
      ],
    ),
  ).toBe(`\uFEFF"'=Title","Value"\r\n"'=HYPERLINK(""x,y"")","-1"\r\n"two\nlines",""`);
  for (const c of ['+', '-', '@', '\t', '\r'])
    expect(toCsv(['x'], [[c + 'cmd']])).toContain(`"'${c}cmd"`);
});
test('sub-cent costs stay distinct from zero', () => {
  expect(money(0.000001)).toBe('<$0.01');
  expect(money(0)).toBe('$0.00');
});
test('rejects year zero and invalid domain IDs before requesting a report', () => {
  expect(
    validateAnalyticsSearch({
      from: '0000-01-01',
      to: '0000-01-31',
      runner_group: 'unknown',
      runbook: 'bad',
      project: 'bad',
    }),
  ).toEqual({});
});

test('preset bookmarks roll with the local day but explicit dates stay fixed', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const link = defaultParseSearch('?range=7');
    vi.setSystemTime(new Date(2026, 11, 31, 9));
    expect(analyticsFilters(validateAnalyticsSearch(link))).toMatchObject({
      from: '2026-12-25',
      to: '2026-12-31',
    });
    vi.setSystemTime(new Date(2027, 0, 1, 9));
    expect(analyticsFilters(validateAnalyticsSearch(link))).toMatchObject({
      from: '2026-12-26',
      to: '2027-01-01',
    });
    expect(
      analyticsFilters(validateAnalyticsSearch({ from: '2026-12-25', to: '2026-12-31' })),
    ).toMatchObject({ from: '2026-12-25', to: '2026-12-31' });
    for (const range of [7, 30, 90, 'this', 'last']) {
      const result = validateAnalyticsSearch(defaultParseSearch(defaultStringifySearch({ range })));
      expect(result).toEqual({ range });
      expect(analyticsFilters(result)).not.toHaveProperty('range');
    }
    expect(validateAnalyticsSearch({ range: 731 })).toEqual({});
  } finally {
    vi.useRealTimers();
  }
});
