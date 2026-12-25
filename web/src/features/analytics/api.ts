import { useQuery } from '@tanstack/react-query';
import { api, type Schemas } from '../../api/client';
import { useMe, type MeView } from '../../api/hooks';
import type { operations } from '../../api/schema';
import type { Bucket, Filters, Split } from './filters';

export type Summary = Schemas['AnalyticsSummary'];
export type Series = Schemas['AnalyticsSeries'];
export type Item = Schemas['AnalyticsItem'];
export type Breakdown = Schemas['AnalyticsBreakdown'];
type BreakdownQuery = operations['get_v1_orgs_org_analytics_breakdown']['parameters']['query'];

export function canReadAnalytics(me?: MeView) {
  return (
    (me?.org.role === 'admin' || me?.org.role === 'owner') &&
    me.credential.projects == null &&
    me.credential.scopes.includes('executions:read')
  );
}

function reportOptions(me: MeView | undefined, org: string, report: string, query: Filters) {
  return {
    queryKey: ['analytics', org, report, query],
    enabled: canReadAnalytics(me) && me?.org.id === org,
  };
}

export function useAnalyticsSummary(org: string, query: Filters) {
  return useQuery({
    ...reportOptions(useMe().data, org, 'summary', query),
    queryFn: async ({ signal }) => {
      const { data } = await api.GET('/v1/orgs/{org}/analytics/summary', {
        params: { path: { org }, query },
        signal,
      });
      return data!;
    },
  });
}
export function useAnalyticsSeries(org: string, filters: Filters, bucket: Bucket, split?: Split) {
  const query = { ...filters, bucket, split };
  return useQuery({
    ...reportOptions(useMe().data, org, 'series', query),
    queryFn: async ({ signal }) => {
      const { data } = await api.GET('/v1/orgs/{org}/analytics/series', {
        params: { path: { org }, query },
        signal,
      });
      return data!;
    },
  });
}
export function useAnalyticsBreakdown(
  org: string,
  filters: Filters,
  by: BreakdownQuery['by'],
  sort?: BreakdownQuery['sort'],
) {
  return useQuery(breakdownOptions(useMe().data, org, filters, by, sort));
}

export function breakdownOptions(
  me: MeView | undefined,
  org: string,
  filters: Filters,
  by: BreakdownQuery['by'],
  sort?: BreakdownQuery['sort'],
) {
  const query = { ...filters, by, sort, limit: 1000 };
  return {
    ...reportOptions(me, org, 'breakdown', query),
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const { data } = await api.GET('/v1/orgs/{org}/analytics/breakdown', {
        params: { path: { org }, query },
        signal,
      });
      return data!;
    },
  };
}
