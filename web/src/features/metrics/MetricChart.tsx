import { formatDuration } from '../../lib/format';
import { BarChart } from '../../ui/charts/BarChart';
import { LineChart } from '../../ui/charts/LineChart';
import { FramedCard } from '../../ui/layout/FramedCard';
import { DataTable } from '../../ui/lists/DataTable';
import { Export } from '../analytics/Reports';
import { percent } from '../analytics/format';
import type { Metric, Point } from './api';

export function metricLabel(metric: Metric, metrics: Metric[]) {
  const { title, step_id, output, unit, type } = metric;
  const name = title + ' · ' + step_id + '.' + output;
  const others = metrics.filter(
    (m) =>
      m.key !== metric.key && m.title === title && m.step_id === step_id && m.output === output,
  );
  if (!others.length) return name;
  const withUnit = unit ? name + ' · ' + unit : name;
  return others.some((m) => m.unit === unit) ? withUnit + ' · ' + type : withUnit;
}

const numberFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 6 });
const exactFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 17 });

export function displayValue(
  metric: Metric,
  value: number | boolean | string,
  format = exactFormat,
) {
  if (typeof value !== 'number') return String(value);
  if (metric.type === 'duration') return formatDuration(value);
  const unit = metric.unit;
  return format.format(value) + (unit && unit !== '%' ? ' ' : '') + (unit ?? '');
}

function optionCount(point: Point, option: string) {
  return point.options && Object.hasOwn(point.options, option) ? point.options[option]! : 0;
}

function stacks(options: string[], points: Point[]) {
  const total = (option: string) => points.reduce((sum, p) => sum + optionCount(p, option), 0);
  const totals = new Map(options.map((option) => [option, total(option)]));
  const top =
    options.length <= 6
      ? options
      : options
          .slice()
          .sort((a, b) => totals.get(b)! - totals.get(a)!)
          .slice(0, 5);
  const grouped = top.length < options.length;
  const labels = [...top];
  if (grouped)
    labels.push(
      top.includes('Other') ? 'Other (' + (options.length - top.length) + ' options)' : 'Other',
    );
  return {
    series: labels.map((label) => ({ label })),
    counts: (point: Point) => {
      const counts = top.map((option) => optionCount(point, option));
      if (grouped) counts.push(point.count - counts.reduce((sum, n) => sum + n, 0));
      return counts;
    },
  };
}

export function MetricChart({
  metric,
  label,
  dates,
  monthly,
  onSelect,
}: {
  metric: Metric;
  label: string;
  dates: string[];
  monthly: boolean;
  onSelect: (date: string) => void;
}) {
  const { title, count, latest, points, type } = metric;
  const source = (
    <p className="text-xs text-fg-muted wrap-anywhere">
      {metric.step_id}.{metric.output}
    </p>
  );
  if (!count || !points.length)
    return (
      <FramedCard title={title} label={label} bodyClassName="grid gap-3 p-4 text-sm text-fg-muted">
        {source}
        No values for these filters. Try a wider date range or another version.
      </FramedCard>
    );
  const options = metric.options ?? [];
  const isBoolean = type === 'boolean';
  const table = <MetricTable label={label} metric={metric} onSelect={onSelect} />;
  const total = isBoolean
    ? percent(points.reduce((sum, p) => sum + p.true_count!, 0) / count) + ' true'
    : type === 'enum'
      ? null
      : 'Average ' +
        displayValue(
          metric,
          points.reduce((sum, p) => sum + p.avg! * (p.count / count), 0),
          numberFormat,
        );
  const summary = (
    <>
      {source}
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm tabular-nums wrap-anywhere">
        {total && <strong>{total}</strong>}
        {latest && <span>Latest {displayValue(metric, latest.value)}</span>}
        <span className="text-fg-muted">
          {count.toLocaleString()} {count === 1 ? 'value' : 'values'}
        </span>
      </div>
    </>
  );
  const common = { title, label, monthly, summary, table, onSelect };
  if (type === 'enum') {
    const { series, counts } = stacks(options, points);
    const byDate = new Map(points.map((p) => [p.date, p]));
    return (
      <BarChart
        {...common}
        series={series}
        rows={dates.map((date) => {
          const point = byDate.get(date);
          return { date, values: point ? counts(point) : [] };
        })}
      />
    );
  }
  return (
    <LineChart
      {...common}
      dates={dates}
      percentage={isBoolean}
      format={(value) =>
        isBoolean ? percent(value / 100) : displayValue(metric, value, numberFormat)
      }
      rows={points.map((p) =>
        isBoolean
          ? { date: p.date, value: 100 * (p.true_count! / p.count) }
          : { date: p.date, value: p.avg!, min: p.min ?? undefined, max: p.max ?? undefined },
      )}
    />
  );
}

function MetricTable({
  metric,
  label,
  onSelect,
}: {
  metric: Metric;
  label: string;
  onSelect: (date: string) => void;
}) {
  const { type, points } = metric;
  const unit = type === 'duration' ? 'ms' : metric.unit;
  const options = metric.options ?? [];
  const isBoolean = type === 'boolean';
  const statistics = ['Average', 'Minimum', 'Maximum'];
  const headers = type === 'enum' ? options : isBoolean ? ['True', 'Percent true'] : statistics;
  const columns = ['Date', 'Count', ...headers];
  // Keep sorting and export in the API's base units, even for formatted durations.
  const csvColumns =
    unit && !isBoolean && type !== 'enum'
      ? ['Date', 'Count', ...statistics.map((name) => name + ' (' + unit + ')')]
      : columns;
  const tableColumns =
    type === 'enum'
      ? ['Date', 'Count', ...options.map((o) => 'Option · ' + o)]
      : type === 'duration'
        ? columns
        : csvColumns;
  function formatCell(value: number, index: number) {
    if (type === 'enum') return value;
    if (isBoolean) return index === 0 ? value : percent(value / 100);
    return displayValue(metric, value);
  }
  const rows = points.map((p): [string, number, ...number[]] => [
    p.date,
    p.count,
    ...(type === 'enum'
      ? options.map((o) => optionCount(p, o))
      : isBoolean
        ? [p.true_count!, 100 * (p.true_count! / p.count)]
        : [p.avg!, p.min!, p.max!]),
  ]);
  return (
    <DataTable
      label={label}
      searchable={false}
      stackAt="compact"
      className="mt-3"
      filters={<Export title={label} columns={csvColumns} rows={rows} />}
      columns={tableColumns}
      rows={rows.map(([date, count, ...values]) => ({
        id: date,
        values: [date, count, ...values],
        cells: [
          <button type="button" className="text-accent underline" onClick={() => onSelect(date)}>
            {date}
          </button>,
          count,
          ...values.map(formatCell),
        ],
      }))}
    />
  );
}
