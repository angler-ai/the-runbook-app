import type { operations } from '../../api/schema';
export const views = ['overview', 'runbooks', 'costs', 'reliability'] as const;
export const splits = ['runner_group', 'project', 'runbook', 'agent', 'model'] as const;
export type Split = (typeof splits)[number];
export type Bucket = 'day' | 'month';
export const dimensions = [...splits, 'status', 'start_kind'] as const;
export type Dimension = (typeof dimensions)[number];
export const choices = {
  status: ['queued', 'running', 'waiting', 'paused', 'succeeded', 'failed', 'cancelled'],
  start_kind: ['schedule', 'webhook', 'call', 'person', 'agent', 'token', 'other'],
} as const;
export const presets = {
  7: 'Last 7 days',
  30: 'Last 30 days',
  90: 'Last 90 days',
  this: 'This month',
  last: 'Last month',
};
type Preset = keyof typeof presets;
// TanStack parses numeric URL values as numbers. Selects supply strings.
export function parsePreset(value: unknown): Preset | undefined {
  if (value === 'this' || value === 'last') return value;
  if (value === 7 || value === '7') return 7;
  if (value === 30 || value === '30') return 30;
  if (value === 90 || value === '90') return 90;
  return undefined;
}
type Range = { from: string; to: string };
type Selections = Pick<
  operations['get_v1_orgs_org_analytics_summary']['parameters']['query'],
  Dimension
>;
export type Selection = { by?: string; key?: string; date?: string; bucket?: string };
export type AnalyticsSearch = Selections &
  Partial<Range> & {
    range?: Preset;
    tz?: string;
    matching?: Selection;
    view?: (typeof views)[number];
    bucket?: Bucket;
    split?: Split;
  };
export type Filters = Selections & Range & { tz: string };

function localDate(date: Date) {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}
export function dateRange(preset: Preset = 30, today = new Date()): Range {
  const y = today.getFullYear(),
    m = today.getMonth();
  if (preset === 'last')
    return { from: localDate(new Date(y, m - 1, 1)), to: localDate(new Date(y, m, 0)) };
  return {
    from: localDate(new Date(y, m, preset === 'this' ? 1 : today.getDate() - preset + 1)),
    to: localDate(today),
  };
}
function validDate(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^\d{4}-\d\d-\d\d$/.test(value) &&
    !value.startsWith('0000') &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().startsWith(value)
  );
}
export function validRange(from: unknown, to: unknown) {
  return (
    validDate(from) &&
    validDate(to) &&
    from <= to &&
    Date.parse(to) - Date.parse(from) <= 730 * 86400000
  );
}
// These filters are parsed as prefixed ULIDs by the core. Agents and model profiles
// use runner-defined strings.
const identifiers = {
  project: /^prj_[0-7][0-9A-HJKMNP-TV-Z]{25}$/,
  runbook: /^rb_[0-7][0-9A-HJKMNP-TV-Z]{25}$/,
  runner_group: /^rg_[0-7][0-9A-HJKMNP-TV-Z]{25}$/,
};
export function validFilter(key: Dimension, value: string) {
  if (!value.trim() || value.includes('\0')) return false;
  if (key === 'status' || key === 'start_kind')
    return choices[key].some((choice) => choice === value);
  return key === 'agent' || key === 'model' || identifiers[key].test(value);
}
export function validateAnalyticsSearch(search: Record<string, unknown>): AnalyticsSearch {
  const result: AnalyticsSearch = {};
  if (search.matching && typeof search.matching === 'object' && !Array.isArray(search.matching)) {
    const { by, key, date, bucket } = search.matching as Selection;
    if (
      typeof by === 'string' &&
      [...dimensions, 'step'].includes(by) &&
      typeof key === 'string' &&
      !key.includes('\0')
    )
      result.matching = { by, key };
    else if (validDate(date) && (bucket === 'day' || bucket === 'month'))
      result.matching = { date, bucket };
    else if (!Object.keys(search.matching).length) result.matching = {};
  }
  if (typeof search.tz === 'string') {
    try {
      new Intl.DateTimeFormat('en', { timeZone: search.tz });
      result.tz = search.tz;
    } catch {
      /* Ignore invalid zones in links. */
    }
  }
  const preset = parsePreset(search.range);
  if (validRange(search.from, search.to)) {
    result.from = search.from as string;
    result.to = search.to as string;
  } else if (preset) result.range = preset;
  const view = views.find((v) => v === search.view);
  const split = splits.find((v) => v === search.split);
  if (view) result.view = view;
  if (split) result.split = split;
  if (search.bucket === 'month' || search.bucket === 'day') result.bucket = search.bucket;
  for (const key of dimensions) {
    const raw = search[key];
    const values = [
      ...new Set(
        (Array.isArray(raw) ? raw : [raw]).filter(
          (v): v is string => typeof v === 'string' && validFilter(key, v),
        ),
      ),
    ];
    if (values.length) Object.assign(result, { [key]: values });
  }
  return result;
}
export function analyticsFilters({
  from,
  to,
  range,
  view: _view,
  matching: _matching,
  bucket: _bucket,
  split: _split,
  ...filters
}: AnalyticsSearch): Filters {
  return {
    ...filters,
    ...(from && to ? { from, to } : dateRange(range)),
    tz: filters.tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  };
}

// UTC calendar coordinates avoid adding or losing days across daylight saving changes.
export function bucketDates(filters: Range, monthly: boolean) {
  const dates: string[] = [];
  const cursor = new Date(filters.from);
  if (monthly) cursor.setUTCDate(1);
  while (cursor.getTime() <= Date.parse(filters.to)) {
    dates.push(cursor.toISOString().slice(0, 10));
    if (monthly) cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    else cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}
