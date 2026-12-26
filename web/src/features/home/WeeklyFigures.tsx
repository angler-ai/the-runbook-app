import type { ReactNode } from 'react';
import { useMe } from '../../api/hooks';
import { Skeleton } from '../../ui/layout';
import { Button } from '../../ui/primitives/button';
import { Sparkline } from '../../ui/status/Sparkline';
import { canReadAnalytics, useAnalyticsSummary } from '../analytics/api';
import { analyticsFilters, dateRange } from '../analytics/filters';
import { money, percent } from '../analytics/format';
import { useRunnerStatus } from '../runner/api';
import { HOME_WINDOW_DAYS, useRecentRuns } from './hooks';
import { dailyRuns, windowStart } from './model';

function Figure({
  label,
  children,
  detail,
  chart,
}: {
  label: string;
  children: ReactNode;
  detail?: ReactNode;
  chart?: ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="flex min-w-0 flex-col justify-between overflow-hidden rounded-lg bg-surface shadow-card ring-1 ring-edge"
    >
      <div className="min-w-0 px-4 pt-3.5 pb-2">
        <p className="text-xs font-medium text-fg-muted">{label}</p>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-2 text-[26px] leading-8 font-semibold tracking-tight tabular-nums wrap-anywhere">
          {children}
          {detail && (
            <span className="text-xs font-normal tracking-normal text-fg-muted">{detail}</span>
          )}
        </div>
      </div>
      {chart}
    </div>
  );
}

function Retry({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-2 text-sm font-normal tracking-normal"
    >
      Could not load
      <Button size="sm" variant="secondary" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

function Spend({ org, projectId, now }: { org: string; projectId: string; now: number }) {
  const summary = useAnalyticsSummary(
    org,
    analyticsFilters({ ...dateRange(HOME_WINDOW_DAYS, new Date(now)), project: [projectId] }),
  );
  const current = summary.data?.current;
  return (
    <Figure
      label="Model spend"
      detail={
        current && current.runs > 0
          ? `${money(current.model_usd / current.runs)} per run`
          : undefined
      }
    >
      {summary.isError ? (
        <Retry onRetry={() => void summary.refetch()} />
      ) : current ? (
        money(current.model_usd)
      ) : (
        <Skeleton className="h-8 w-20" />
      )}
    </Figure>
  );
}

export function WeeklyFigures({ projectId, now }: { projectId: string; now: number }) {
  const me = useMe().data;
  const runner = useRunnerStatus(
    me?.credential.scopes.includes('runner:read') ? me.org.id : undefined,
  );
  const recent = useRecentRuns(projectId, windowStart(now, HOME_WINDOW_DAYS));
  const data = recent.data;
  // Like Analytics, a cancelled run counts neither for nor against.
  const finished =
    data?.entries.filter((run) => run.status === 'succeeded' || run.status === 'failed') ?? [];
  const successes = finished.filter((run) => run.status === 'succeeded');
  const succeeded = successes.length;
  const series = data && dailyRuns(data.entries, now, HOME_WINDOW_DAYS, data.complete);
  const successSeries = series && dailyRuns(successes, now, HOME_WINDOW_DAYS, true);
  const showCharts = series && series.filter((n) => n > 0).length >= 2;
  const showSpend =
    me && canReadAnalytics(me) && runner.data?.install_id && runner.data.runners.length > 0;
  return (
    <section
      aria-label="Weekly figures"
      className={`grid min-w-0 gap-4 ${showSpend ? 'md:grid-cols-3' : 'sm:grid-cols-2'}`}
    >
      {recent.isError ? (
        <div className="rounded-lg bg-surface p-4 ring-1 ring-edge md:col-span-2">
          <Retry onRetry={() => void recent.refetch()} />
        </div>
      ) : (
        <>
          <Figure
            label="Runs, last 7 days"
            chart={
              showCharts ? (
                <Sparkline
                  area="accent"
                  series={series}
                  label={`Runs started per day, last 7 days: ${series.join(', ')}`}
                />
              ) : null
            }
          >
            {data ? (
              data.complete ? (
                data.entries.length
              ) : (
                `At least ${data.entries.length}`
              )
            ) : (
              <Skeleton className="h-8 w-16" />
            )}
          </Figure>
          <Figure
            label="Succeeded"
            chart={
              showCharts && successSeries && succeeded > 0 ? (
                <Sparkline
                  area="mint"
                  series={successSeries}
                  label={`Successful runs by start day, last 7 days: ${successSeries.join(', ')}`}
                />
              ) : null
            }
            detail={
              data?.complete && finished.length > 0
                ? `${succeeded} of ${finished.length}`
                : undefined
            }
          >
            {!data ? (
              <Skeleton className="h-8 w-16" />
            ) : !data.complete ? (
              <span className="text-base font-medium tracking-normal">At least {succeeded}</span>
            ) : finished.length ? (
              percent(succeeded / finished.length)
            ) : (
              <span className="text-base font-medium tracking-normal">No finished runs</span>
            )}
          </Figure>
        </>
      )}
      {showSpend && <Spend org={me.org.id} projectId={projectId} now={now} />}
    </section>
  );
}
