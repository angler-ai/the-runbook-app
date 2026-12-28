import { useState } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { X } from 'lucide-react';
import { ApiError } from '../../api/client';
import { EmptyState, ErrorState } from '../../ui/layout';
import { Button } from '../../ui/primitives/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../ui/primitives/dialog';
import { Input } from '../../ui/primitives/input';
import { statusLabel } from '../../ui/status/StatusPill';
import { BucketControl, DateControls, selectClass } from '../analytics/Controls';
import { bucketDates } from '../analytics/filters';
import { metricsQuery, valuesQuery, type Metric } from './api';
import { finished, metricFilters, type MetricSearch, type MetricFilters } from './filters';
import { RunChart } from './RunChart';
import { MetricChart, displayValue, metricLabel } from './MetricChart';

interface Props {
  project: string;
  runbook: string;
  search: MetricSearch;
  onChange: (search: MetricSearch) => void;
}

function Controls({
  search,
  onChange,
  filters,
}: Pick<Props, 'search' | 'onChange'> & { filters: MetricFilters }) {
  const { from, to, tz, status = [], version = [] } = filters;
  const { range, bucket } = search;
  const calendar = {
    search: {
      from: search.from,
      to: search.to,
      range: range === '24h' ? undefined : range,
      bucket,
    },
    onChange: (changes: Pick<MetricSearch, 'range' | 'from' | 'to' | 'bucket'>) =>
      onChange({ ...search, ...changes }),
  };
  const update = (key: 'versions' | 'status', values: (number | string)[]) =>
    onChange({ ...search, [key]: values.join(',') || undefined });
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <DateControls
        lastDay={{
          active: range === '24h',
          select: () =>
            onChange({
              ...search,
              from: undefined,
              to: undefined,
              bucket: undefined,
              range: '24h',
            }),
        }}
        {...calendar}
        key={range ?? from + ':' + to}
        filters={filters}
      />
      {range !== '24h' && <BucketControl {...calendar} />}
      <div>
        <select
          aria-label="Run status"
          className={selectClass}
          value=""
          onChange={(e) => update('status', [...status, e.target.value])}
        >
          <option value="" disabled>
            {status.length ? 'Add status' : 'All statuses'}
          </option>
          {finished
            .filter((s) => !status.includes(s))
            .map((s) => (
              <option key={s} value={s}>
                {statusLabel(s)}
              </option>
            ))}
        </select>
      </div>
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget;
          const v = Number(new FormData(form).get('version'));
          if (Number.isSafeInteger(v) && v > 0 && !version.includes(v))
            update('versions', [...version, v]);
          form.reset();
        }}
      >
        <Input
          className="w-28"
          type="number"
          min={1}
          required
          name="version"
          aria-label="Version"
          placeholder="Version"
        />
        <Button type="submit" variant="secondary">
          Add version
        </Button>
      </form>
      {finished
        .filter((s) => status.includes(s))
        .map((s) => (
          <Button
            key={s}
            variant="secondary"
            aria-label={'Remove status ' + statusLabel(s)}
            onClick={() =>
              update(
                'status',
                status.filter((v) => v !== s),
              )
            }
          >
            {statusLabel(s)} <X />
          </Button>
        ))}
      {version.map((v) => (
        <Button
          key={v}
          variant="secondary"
          aria-label={'Remove version ' + v}
          onClick={() =>
            update(
              'versions',
              version.filter((n) => n !== v),
            )
          }
        >
          v{v} <X />
        </Button>
      ))}
      {(version.length > 0 || status.length > 0 || search.from || range || bucket) && (
        <Button variant="ghost" onClick={() => onChange({})}>
          Reset
        </Button>
      )}
      <span className="text-xs text-fg-muted sm:ml-auto">
        {range === '24h' ? 'Per run' : from + ' to ' + to} · {tz}
      </span>
    </div>
  );
}

function ReadError({
  error,
  retry,
  subject,
}: {
  error: unknown;
  retry: () => void;
  subject: string;
}) {
  const denied = error instanceof ApiError && error.status === 403;
  return (
    <ErrorState
      title={
        denied
          ? 'You need access to this runbook’s runs to see ' + subject + '.'
          : 'Could not load ' + subject
      }
      onRetry={denied ? undefined : retry}
    />
  );
}
type Selection = { metric: Metric; label: string; date: string; trigger: Element | null };
function Values({
  project,
  runbook,
  selection,
  filters,
  close,
}: Pick<Props, 'project' | 'runbook'> & {
  selection: Selection;
  filters: MetricFilters;
  close: () => void;
}) {
  const { metric, label, date } = selection;
  const { bucket, tz } = filters;
  const query = useInfiniteQuery(
    valuesQuery({ project, runbook }, { ...filters, date, key: metric.key }),
  );
  const values = query.data?.pages.flatMap((p) => p.values) ?? [];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent
        className="sm:max-w-2xl"
        onCloseAutoFocus={(event) => {
          if (selection.trigger instanceof HTMLElement) {
            event.preventDefault();
            selection.trigger.focus();
          }
        }}
      >
        <DialogTitle className="pr-9" aria-label={label}>
          {metric.title}
        </DialogTitle>
        <DialogDescription>
          {metric.step_id}.{metric.output} · {bucket === 'month' ? date.slice(0, 7) : date} · {tz}.
          Run details may have expired.
        </DialogDescription>
        {query.isPending ? (
          <p role="status">Loading values…</p>
        ) : query.isError ? (
          <ReadError error={query.error} retry={() => void query.refetch()} subject="values" />
        ) : values.length ? (
          <ul className="divide-y divide-border">
            {values.map((row) => (
              <li
                key={row.execution_id + ':' + row.step_run_id}
                className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2 text-sm"
              >
                <strong>{displayValue(metric, row.value)}</strong>
                <span className="text-fg-muted">
                  {new Date(row.at_ms).toLocaleString(undefined, { timeZone: tz })} · v{row.version}
                </span>
                <Link
                  className="font-mono text-xs text-accent underline"
                  to="/x/$exe"
                  params={{ exe: row.execution_id }}
                >
                  {row.execution_id}
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p>No matching values.</p>
        )}
        {!query.isError && query.hasNextPage && (
          <Button disabled={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
            Load more
          </Button>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function MetricsTab({ project, runbook, search, onChange }: Props) {
  const filters = metricFilters(search);
  const query = useQuery(metricsQuery({ project, runbook }, filters, search.range === '24h'));
  const [selected, setSelected] = useState<Selection>();
  const monthly = query.data?.bucket === 'month';
  const dates = bucketDates(filters, monthly);
  return (
    <div className="grid min-w-0 gap-4">
      <Controls search={search} filters={filters} onChange={onChange} />
      {query.isPending ? (
        <p role="status">Loading metrics…</p>
      ) : query.isError ? (
        <ReadError error={query.error} retry={() => void query.refetch()} subject="metrics" />
      ) : !query.data.metrics.length ? (
        <EmptyState
          title="No metrics for these filters"
          description="Try a different date range or version. To start collecting values, choose Track as metric on a step output or set metric: true, then publish and run the runbook."
        />
      ) : (
        <div className="grid min-w-0 items-start gap-4 xl:grid-cols-2">
          {query.data.metrics.map((metric) => {
            const label = metricLabel(metric, query.data.metrics);
            if (query.data.end_ms && metric.points.length)
              return (
                <RunChart
                  key={metric.key}
                  metric={metric}
                  label={label}
                  end={query.data.end_ms}
                  tz={filters.tz}
                />
              );
            return (
              <MetricChart
                key={metric.key}
                label={label}
                metric={metric}
                dates={dates}
                monthly={monthly}
                onSelect={(date) =>
                  setSelected({ metric, label, date, trigger: document.activeElement })
                }
              />
            );
          })}
        </div>
      )}
      {selected && query.isSuccess && (
        <Values
          project={project}
          runbook={runbook}
          selection={selected}
          filters={filters}
          close={() => setSelected(undefined)}
        />
      )}
    </div>
  );
}
