import {
  analyticsFilters,
  validateAnalyticsSearch,
  type AnalyticsSearch,
} from '../analytics/filters';

export type MetricSearch = Pick<AnalyticsSearch, 'from' | 'to' | 'tz' | 'range' | 'bucket'> & {
  status?: string;
  versions?: string;
};

export const finished = ['succeeded', 'failed', 'cancelled'] as const;

export function validateMetricSearch(raw: Record<string, unknown>): MetricSearch {
  const { from, to, range, tz, bucket, status } = validateAnalyticsSearch({
    ...raw,
    status: typeof raw.status === 'string' ? raw.status.split(',') : raw.status,
  });
  const statuses = status?.filter((s) => finished.some((f) => f === s));
  const versions = [
    ...new Set(
      String(raw.versions ?? '')
        .split(',')
        .filter((v) => /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v))),
    ),
  ];
  return {
    ...(from && to ? { from, to } : {}),
    ...(range ? { range } : {}),
    ...(tz ? { tz } : {}),
    ...(bucket ? { bucket } : {}),
    ...(statuses?.length ? { status: statuses.join(',') } : {}),
    ...(versions.length ? { versions: versions.join(',') } : {}),
  };
}

export function metricFilters({ from, to, tz, range, bucket, status, versions }: MetricSearch) {
  return {
    ...analyticsFilters({ from, to, tz, range }),
    bucket: bucket ?? 'day',
    status: status ? finished.filter((s) => status.split(',').includes(s)) : undefined,
    version: versions?.split(',').map(Number),
  };
}
export type MetricFilters = ReturnType<typeof metricFilters>;
