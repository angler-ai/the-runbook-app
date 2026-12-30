import { FramedCard } from '../../ui/layout/FramedCard';
import { Download } from 'lucide-react';
import { DrillContext } from './MatchingRuns';
import { useContext, type ReactNode } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import { ApiError } from '../../api/client';
import { EmptyState, ErrorState } from '../../ui/layout';
import { DataTable } from '../../ui/lists/DataTable';
import { Button } from '../../ui/primitives/button';
import { formatDuration } from '../../lib/format';
import type { Breakdown, Item, Summary } from './api';
import { downloadCsv } from './csv';
import { money, percent, valueLabel } from './format';

export function Result<T>({
  query,
  children,
}: {
  query: UseQueryResult<T>;
  children: (data: T) => ReactNode;
}) {
  if (query.error)
    return (
      <ErrorState
        title="Could not load analytics"
        code={query.error instanceof ApiError ? query.error.code : undefined}
        onRetry={() => void query.refetch()}
      />
    );
  if (query.isPending)
    return (
      <p role="status" className="text-sm text-fg-muted">
        Loading analytics…
      </p>
    );
  return children(query.data);
}
export function Notes({ summary }: { summary: Summary }) {
  const drill = useContext(DrillContext);
  const start = Date.parse(summary.from);
  const hasPrior =
    summary.data_since &&
    Date.parse(summary.data_since) <= 2 * start - Date.parse(summary.to) - 86400000;
  return (
    <div className="grid gap-1 text-xs text-fg-muted">
      <div className="flex flex-wrap gap-4 border-t border-edge py-3 text-sm">
        <strong>Period total</strong>
        <button type="button" className="underline" onClick={() => drill?.({})}>
          {summary.current.runs.toLocaleString()} runs
        </button>
        <span>{money(summary.current.total_usd)}</span>
        {summary.current.assistant_usd != null && (
          <span>Assistant {money(summary.current.assistant_usd)}</span>
        )}
        {summary.current.summaries_usd != null && (
          <span>Summaries {money(summary.current.summaries_usd)}</span>
        )}
        <span>{summary.current.failed} failed</span>
        {hasPrior && (
          <span>
            Previous period {summary.previous.runs} runs · {money(summary.previous.total_usd)}
          </span>
        )}
      </div>
      {summary.data_since && summary.from < summary.data_since && (
        <p>History starts on {summary.data_since}.</p>
      )}
      {summary.current.total_usd > 0 && summary.current.compute_usd === 0 && (
        <p>
          No compute cost was recorded in this period. Compute cost requires a rate on the runner.
        </p>
      )}
    </div>
  );
}
export function Tiles({ items }: { items: { title: string; value: string; detail?: string }[] }) {
  return (
    <dl className="grid grid-cols-2 gap-3 sm:grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))]">
      {items.map(({ title, value, detail }) => (
        <div
          key={title}
          className="rounded-lg bg-surface p-4 shadow-card ring-1 ring-edge last:odd:max-sm:col-span-2"
        >
          <dt className="text-xs font-medium text-fg-muted">{title}</dt>
          <dd className="mt-1 break-words text-xl font-semibold tabular-nums">{value}</dd>
          {detail && <dd className="text-xs text-fg-muted">{detail}</dd>}
        </div>
      ))}
    </dl>
  );
}
export function Export({
  title,
  columns,
  rows,
}: {
  title: string;
  columns: string[];
  rows: (string | number | null)[][];
}) {
  return (
    <Button variant="secondary" onClick={() => downloadCsv(title, columns, rows)}>
      <Download />
      Export CSV
    </Button>
  );
}
export type Column = [keyof Item, string, ((v: number) => string)?];
export const costColumns: Column[] = [
  ['total_usd', 'Cost', money],
  ['share', 'Share', percent],
  ['runs', 'Runs'],
  ['cost_per_run_usd', 'Per run', money],
  ['model_usd', 'Model cost', money],
  ['compute_usd', 'Compute', money],
  ['assistant_usd', 'Assistant', money],
  ['summaries_usd', 'Summaries', money],
  ['input_tokens', 'Input tokens'],
  ['output_tokens', 'Output tokens'],
  ['cached_tokens', 'Cached tokens'],
];
export const runColumns: Column[] = [
  ['runs', 'Runs'],
  ['success_rate', 'Success', percent],
  ['failed', 'Failed'],
  ['cancelled', 'Cancelled'],
  ['duration_p50_ms', 'Median time', formatDuration],
  ['duration_p95_ms', 'P95 time', formatDuration],
  ['total_usd', 'Cost', money],
  ['cost_per_run_usd', 'Per run', money],
];
function csvHeader([key, label]: Column) {
  if (key.endsWith('_usd')) return label + ' (USD)';
  if (key.endsWith('_ms')) return label + ' (ms)';
  if (key === 'share' || key === 'success_rate') return label + ' (fraction)';
  return label;
}

export function ReportTable({
  title,
  dimension,
  columns,
  data,
}: {
  title: string;
  dimension: string;
  columns: Column[];
  data: Breakdown;
}) {
  const drill = useContext(DrillContext);
  const fields: Column[] = [['label', dimension], ...columns];
  if (data.items.some((item) => item.project_label) && data.by !== 'project')
    fields.push(['project_label', 'Project']);
  const headers = fields.map(([, label]) => label);
  const rows = data.items.map((raw) => {
    const item = { ...raw, label: valueLabel(data.by, raw.key, raw.label) };
    const values = fields.map(([key]) => item[key] ?? null);
    return {
      id: item.key,
      values,
      cells: fields.map(([key, , format]) => {
        const value = item[key];
        if (value == null) return '–';
        if (key === 'label' && drill && item.key)
          return (
            <button
              type="button"
              className="min-w-20 text-left wrap-anywhere underline"
              onClick={() => drill({ by: data.by, key: item.key })}
            >
              {item.label}
            </button>
          );
        if (typeof value === 'string')
          return <span className="block min-w-20 wrap-anywhere font-medium">{value}</span>;
        return (
          <span className="whitespace-nowrap tabular-nums">
            {format ? format(value) : value.toLocaleString()}
          </span>
        );
      }),
    };
  });
  if (!rows.length)
    return (
      <EmptyState
        title={'No ' + title.toLowerCase()}
        description="Try another period or clear a filter."
      />
    );
  return (
    <FramedCard
      title={title}
      headingLevel={3}
      action={
        <Export
          title={title}
          columns={fields.map(csvHeader)}
          rows={rows.map((row) => row.values)}
        />
      }
    >
      {data.truncated && (
        <p className="px-4 py-3 text-xs text-fg-muted">
          Showing the first 1,000 results. Narrow the filters to see more.
        </p>
      )}
      <DataTable
        framed
        label={title}
        columns={headers}
        rows={rows}
        searchable={false}
        stackAt={columns === costColumns ? 'wide' : undefined}
        numericColumns={columns
          .filter(([key]) => key !== 'runbook_label')
          .map(([, label]) => label)}
      />
    </FramedCard>
  );
}
