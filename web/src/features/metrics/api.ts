import { api, type Schemas } from '../../api/client';
import type { operations } from '../../api/schema';
import type { MetricFilters } from './filters';

export type RunMetrics = Schemas['RunMetrics'];
export type Metric = Schemas['Metric'];
export type Point = Schemas['MetricPoint'];
type Values = Schemas['MetricValues'];
type Path =
  operations['get_v1_projects__project__runbooks__runbook__metrics']['parameters']['path'];
type ValuesQuery =
  operations['get_v1_projects__project__runbooks__runbook__metrics_values']['parameters']['query'];

const route = '/v1/projects/{project}/runbooks/{runbook}/metrics';
const valuesRoute = `${route}/values` as const;

export function metricsQuery(path: Path, filters: MetricFilters, runs = false) {
  const { tz, status, version } = filters;
  const query = runs ? { tz, status, version, bucket: 'run' as const } : filters;
  return {
    queryKey: ['run-metrics', path, query],
    queryFn: async ({ signal }: { signal: AbortSignal }) =>
      (await api.GET(route, { params: { path, query }, signal })).data!,
  };
}

export function valuesQuery(path: Path, query: ValuesQuery) {
  return {
    queryKey: ['run-metrics', path, 'values', query],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({
      signal,
      pageParam,
    }: {
      signal: AbortSignal;
      pageParam: string | undefined;
    }) =>
      (
        await api.GET(valuesRoute, {
          params: { path, query: { ...query, before: pageParam } },
          signal,
        })
      ).data!,
    getNextPageParam: (page: Values) => page.next ?? undefined,
  };
}
