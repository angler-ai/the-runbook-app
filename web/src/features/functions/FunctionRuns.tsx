import { useState } from 'react';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api, ApiError, type Schemas } from '../../api/client';
import { formatDuration } from '../../lib/format';
import { BarChart } from '../../ui/charts/BarChart';
import { LogBlock } from '../../ui/execution/LogBlock';
import { EmptyState, ErrorState } from '../../ui/layout';
import { FramedCard } from '../../ui/layout/FramedCard';
import { Button } from '../../ui/primitives';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/primitives/dialog';
import { StatusPill, type AnyStatus } from '../../ui/status/StatusPill';
import { selectClass } from '../analytics/Controls';
import { Rows } from '../runner/presentation';
import { textLink } from '../runner/runnerForms';

const path = '/v1/projects/{p}/functions/{name}/runs';
const from = '/p/$project/functions/$function';
type Run = Schemas['FunctionRun'];
type Metric = Schemas['FunctionRunMetrics'];
type Props = {
  project: string;
  projectRef: string;
  name: string;
  versions: number[];
  runbooks: { runbook_id: string; slug: string; title?: string | null }[];
};
const missing = 'Not recorded';
const filterClass = selectClass + ' max-w-full sm:w-auto';
const version = (n?: number | null) => (n == null ? 'Draft' : 'v' + n);
const duration = (ms: number) => (ms < 1000 ? ms.toLocaleString() + ' ms' : formatDuration(ms));
const rate = (n: number) =>
  n.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 });
const source = (run: Run) =>
  run.source === 'draft' ? 'Draft test' : run.source === 'webhook' ? 'Webhook' : 'Runbook';
const statuses = [
  'succeeded',
  'failed',
  'running',
  'queued',
  'cancelled',
  'expired',
  'timed_out',
  'blocked',
  'skipped',
  'waiting',
  'ready',
];

function Charts({ metrics }: { metrics: Metric[] }) {
  const codes = Array.from(new Set(metrics.flatMap((m) => Object.keys(m.exit_codes))));
  const chart = (
    title: string,
    field: 'runs' | 'failure_rate' | 'median_ms' | 'slowest_ms',
    format?: (v: number) => string,
  ) => {
    const rows = metrics.map((m) => ({
      date: version(m.version),
      values: m[field] == null ? [] : [m[field]],
    }));
    return rows.some((r) => r.values.length) ? (
      <BarChart
        title={title}
        category="Version"
        series={[{ label: title }]}
        rows={rows}
        format={format}
      />
    ) : (
      <FramedCard title={title} headingLevel={3} bodyClassName="p-4 text-sm text-fg-muted">
        {missing}
      </FramedCard>
    );
  };
  return (
    <div className="grid min-w-0 gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-5">
      {chart('Runs', 'runs')}
      {chart('Failure rate', 'failure_rate', rate)}
      {chart('Median duration', 'median_ms', duration)}
      {chart('Slowest duration', 'slowest_ms', duration)}
      <BarChart
        title="Exit codes"
        category="Version"
        series={codes.map((code, i) => ({
          label: code === 'unknown' ? missing : 'Exit ' + code,
          color: i >= 9 ? 'var(--rb-color-text-muted)' : undefined,
        }))}
        rows={metrics.map((m) => ({
          date: version(m.version),
          values: codes.map((code) => m.exit_codes[code] ?? 0),
        }))}
        summary={
          codes.length === 1 ? (codes[0] === 'unknown' ? missing : 'Exit ' + codes[0]) : undefined
        }
      />
    </div>
  );
}

function RunDetails({
  p,
  name,
  run,
  close,
}: {
  p: string;
  name: string;
  run: Run;
  close: () => void;
}) {
  const detail = useQuery({
    queryKey: ['function-run', p, name, run.id],
    gcTime: 0,
    retry: false,
    queryFn: async () =>
      (
        await api.GET('/v1/projects/{p}/functions/{name}/runs/{run}', {
          params: { path: { p, name, run: run.id } },
        })
      ).data!,
  });
  const data = detail.data;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent className="min-w-0 sm:max-w-3xl">
        <DialogTitle className="pr-8">
          {name} · {version(run.version)}
        </DialogTitle>
        <DialogDescription>
          {source(run)} · {new Date(run.at_ms).toLocaleString()} · Attempt {run.attempt}
        </DialogDescription>
        {detail.isError ? (
          detail.error instanceof ApiError && detail.error.status === 410 ? (
            <p>This run’s data has expired.</p>
          ) : (
            <ErrorState
              title="Could not load run data"
              message="The run may have been deleted or you may no longer have access."
              onRetry={() => void detail.refetch()}
            />
          )
        ) : data ? (
          <div className="grid min-w-0 gap-4 text-sm">
            <div className="flex flex-wrap items-center gap-4">
              <StatusPill status={run.status as AnyStatus} />
              <span>Exit code · {run.exit_code ?? missing}</span>
              <span>
                Duration · {run.duration_ms == null ? missing : duration(run.duration_ms)}
              </span>
            </div>
            {(['inputs', 'outputs'] as const).map((key) => (
              <div key={key} className="min-w-0">
                <h3 className="mb-2 font-semibold">{key === 'inputs' ? 'Input' : 'Output'}</h3>
                {data[key] == null ? (
                  <p className="text-fg-muted">
                    {key === 'inputs' && run.source === 'draft'
                      ? 'Draft input is no longer available.'
                      : missing}
                  </p>
                ) : (
                  <pre className="max-h-64 overflow-auto rounded-md bg-frame p-3 text-xs">
                    {JSON.stringify(data[key], null, 2)}
                  </pre>
                )}
              </div>
            ))}
            {data.logs_truncated && (
              <p className="text-fg-muted">
                Only the first 10,000 appended lines are shown. Open the execution for the full step
                log.
              </p>
            )}
            {data.logs.length ? (
              <LogBlock defaultOpen label="Logs" lines={data.logs} />
            ) : (
              <p className="text-fg-muted">No logs recorded.</p>
            )}
          </div>
        ) : (
          <p role="status">Loading run data…</p>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function FunctionRuns({ project: p, projectRef, name, versions, runbooks }: Props) {
  const search = useSearch({ from: '/_authenticated/p/$project/functions/$function' });
  const navigate = useNavigate({ from });
  const [opened, setOpened] = useState<Run>();
  const filters = {
    range: search.runRange ?? '7d',
    version: search.runVersion,
    status: search.runStatus,
    runbook: search.runbook,
  };
  const update = (key: 'runStatus' | 'runRange' | 'runVersion' | 'runbook', value: string) =>
    void navigate({
      search: (prev) => ({ ...prev, [key]: value || undefined }),
      resetScroll: false,
      ignoreBlocker: true,
    });
  const runs = useInfiniteQuery({
    queryKey: ['function-runs', p, name, filters],
    retry: false,
    gcTime: 0,
    queryFn: async ({ pageParam }) =>
      (
        await api.GET(path, {
          params: { path: { p, name }, query: { ...filters, cursor: pageParam } },
        })
      ).data!,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next_cursor ?? undefined,
  });
  const first = runs.data?.pages[0];
  const rows = runs.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <section aria-label="Function activity" className="mb-5 grid min-w-0 gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto font-semibold">Runs by version</h2>
        <select
          className={filterClass}
          aria-label="Time range"
          value={filters.range}
          onChange={(e) => update('runRange', e.target.value)}
        >
          <option value="24h">Last 24 hours</option>
          <option value="7d">Last 7 days</option>
          <option value="30d">Last 30 days</option>
        </select>
        <select
          className={filterClass}
          aria-label="Run status"
          value={filters.status ?? ''}
          onChange={(e) => update('runStatus', e.target.value)}
        >
          <option value="">All statuses</option>
          {statuses.map((s) => (
            <option key={s} value={s}>
              {s[0]!.toUpperCase() + s.slice(1).replace('_', ' ')}
            </option>
          ))}
        </select>
        <select
          className={filterClass}
          aria-label="Run version"
          value={filters.version ?? ''}
          onChange={(e) => update('runVersion', e.target.value)}
        >
          <option value="">All versions</option>
          <option value="draft">Draft</option>
          {Array.from(
            new Set([
              ...versions.map(String),
              ...(filters.version && filters.version !== 'draft' ? [filters.version] : []),
            ]),
          ).map((v) => (
            <option key={v} value={v}>
              v{v}
            </option>
          ))}
        </select>
        <select
          className={filterClass}
          aria-label="Runbook"
          value={filters.runbook ?? ''}
          onChange={(e) => update('runbook', e.target.value)}
        >
          <option value="">All runbooks</option>
          {filters.runbook && !runbooks.some((rb) => rb.slug === filters.runbook) && (
            <option value={filters.runbook}>{filters.runbook}</option>
          )}
          {runbooks.map((rb) => (
            <option key={rb.runbook_id} value={rb.slug}>
              {rb.title || rb.slug}
            </option>
          ))}
        </select>
        <Button
          variant="secondary"
          size="sm"
          disabled={runs.isFetching}
          onClick={() => void runs.refetch()}
        >
          Refresh
        </Button>
      </div>
      {runs.isPending ? (
        <p role="status">Loading runs…</p>
      ) : runs.isError ? (
        <ErrorState
          title="Could not load function runs"
          message={
            runs.error instanceof ApiError && runs.error.status === 403
              ? 'You need permission to read executions in this project.'
              : 'Check the filters or try again.'
          }
          onRetry={() => void runs.refetch()}
        />
      ) : !rows.length ? (
        <EmptyState
          title="No matching runs"
          description="Try a longer time range or change the filters."
        />
      ) : (
        <>
          {first?.truncated && (
            <p role="status">
              Showing the newest 10,000 matching attempts. Narrow the filters for more detail.
            </p>
          )}
          {first && <Charts metrics={first.metrics} />}
          <Rows
            title="Recent runs"
            label="Recent runs"
            columns={[
              'Time',
              'Version',
              'Runbook',
              'Step',
              'Source',
              'Status',
              'Attempt',
              'Exit code',
              'Duration',
            ]}
            numericColumns={['Attempt', 'Exit code', 'Duration']}
            rows={rows.map((row) => {
              const time = new Date(row.at_ms).toLocaleString();
              return {
                id: row.id,
                cells: [
                  <button
                    className={textLink}
                    aria-label={'Open run ' + time}
                    onClick={() => setOpened(row)}
                  >
                    {time}
                  </button>,
                  version(row.version),
                  row.runbook_id ? (
                    <Link
                      className={textLink}
                      to="/p/$project/runbooks/$rb"
                      params={{ project: projectRef, rb: row.runbook_id }}
                    >
                      {row.runbook}
                    </Link>
                  ) : (
                    '—'
                  ),
                  row.execution_id ? (
                    <Link
                      className={textLink}
                      to="/x/$exe"
                      params={{ exe: row.execution_id }}
                      search={{ step: row.step_run_id ?? undefined }}
                    >
                      {row.step ?? 'Execution'}
                    </Link>
                  ) : (
                    '—'
                  ),
                  source(row),
                  <StatusPill status={row.status as AnyStatus} />,
                  row.attempt,
                  row.exit_code ?? missing,
                  row.duration_ms == null ? missing : duration(row.duration_ms),
                ],
              };
            })}
          />
          {runs.hasNextPage && (
            <Button
              variant="secondary"
              className="justify-self-center"
              disabled={runs.isFetchingNextPage}
              onClick={() => void runs.fetchNextPage()}
            >
              Load more runs
            </Button>
          )}
        </>
      )}
      {opened && <RunDetails p={p} name={name} run={opened} close={() => setOpened(undefined)} />}
    </section>
  );
}
