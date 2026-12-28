import { createContext, type ReactNode } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { api } from '../../api/client';
import { Dialog, DialogContent, DialogTitle, DialogDescription } from '../../ui/primitives/dialog';
import { Button } from '../../ui/primitives/button';
import { ExecutionTable } from '../../ui/lists';
import { money } from './format';
import { type AnalyticsSearch, type Selection, type Filters } from './filters';

export const DrillContext = createContext<((selection: Selection) => void) | undefined>(undefined);

export function MatchingRuns({
  org,
  filters,
  children,
  search,
  onChange,
}: {
  org: string;
  filters: Filters;
  children: ReactNode;
  search: AnalyticsSearch;
  onChange: (next: AnalyticsSearch) => void;
}) {
  const selection = search.matching;
  const select = (matching?: Selection) =>
    onChange({ ...search, from: filters.from, to: filters.to, tz: filters.tz, matching });
  const query = { ...filters, ...selection };
  const runs = useInfiniteQuery({
    enabled: !!selection,
    queryKey: ['analytics', org, 'runs', query],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) =>
      (
        await api.GET('/v1/orgs/{org}/analytics/runs', {
          params: { path: { org }, query: { ...query, before: pageParam } },
          signal,
        })
      ).data!,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  const summary = runs.data?.pages[0];
  const rows = runs.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <DrillContext.Provider value={select}>
      {children}
      <Dialog
        open={!!selection}
        onOpenChange={(open) => {
          if (!open) select(undefined);
        }}
      >
        <DialogContent className="max-h-[80vh] overflow-auto sm:max-w-4xl">
          <DialogTitle>Matching runs</DialogTitle>
          <DialogDescription>
            {summary && (
              <>
                {summary.total} matching {summary.total === 1 ? 'run' : 'runs'}.{' '}
                {summary.deleted > 0 && (
                  <>
                    {summary.deleted} of these {summary.deleted === 1 ? 'was' : 'were'}{' '}
                    deleted.{' '}
                  </>
                )}
                {summary.untied_usd > 0 && (
                  <>{money(summary.untied_usd)} came from webhook function calls without a run. </>
                )}
              </>
            )}
            Runs count by creation date. Charges count by report date.
          </DialogDescription>
          {runs.isPending && <p role="status">Loading runs…</p>}
          {runs.error && <p role="alert">Could not load runs.</p>}
          {summary && (
            <ExecutionTable
              compact
              executions={rows}
              emptyState={<p>No matching runs.</p>}
              renderTitle={(run) =>
                run.deleted ? (
                  'Deleted run'
                ) : (
                  <>
                    <Link
                      className="font-medium underline wrap-anywhere"
                      to="/x/$exe"
                      params={{ exe: run.id }}
                    >
                      {run.title || 'Untitled run'}
                    </Link>
                    {run.slack_feedback && (
                      <span className="block text-sm">
                        Slack feedback · {run.slack_feedback.up} helpful · {run.slack_feedback.down}{' '}
                        unhelpful
                      </span>
                    )}
                  </>
                )
              }
            />
          )}
          {runs.hasNextPage && (
            <Button disabled={runs.isFetchingNextPage} onClick={() => void runs.fetchNextPage()}>
              Load more
            </Button>
          )}
        </DialogContent>
      </Dialog>
    </DrillContext.Provider>
  );
}
