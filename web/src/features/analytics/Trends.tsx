import { useContext } from 'react';
import { DrillContext } from './MatchingRuns';
import { statusLabel } from '../../ui/status/StatusPill';
import { BarChart, type ChartRow } from '../../ui/charts/BarChart';
import type { ChartSeries } from '../../ui/charts/ChartLegend';
import type { Series } from './api';
import type { Filters } from './filters';
import { money, valueLabel } from './format';
import { Export } from './Reports';

function Trend({
  title,
  series,
  rows,
  monthly,
  cost,
}: {
  title: string;
  series: ChartSeries[];
  rows: ChartRow[];
  monthly: boolean;
  cost?: boolean;
}) {
  const drill = useContext(DrillContext);
  return (
    <BarChart
      onSelect={drill ? (date) => drill({ date, bucket: monthly ? 'month' : 'day' }) : undefined}
      title={title}
      series={series}
      rows={rows}
      monthly={monthly}
      format={cost ? money : undefined}
      exportAction={
        <Export
          title={title}
          columns={['Date', ...series.map((s) => (cost ? s.label + ' (USD)' : s.label))]}
          rows={rows.map(({ date, values }) => [date, ...values])}
        />
      }
    />
  );
}
export function Outcomes({ data }: { data: Series }) {
  const rows = data.points.map(({ date, runs, succeeded, failed, cancelled }) => ({
    date,
    values: [succeeded, failed, cancelled, runs - succeeded - failed - cancelled],
  }));
  return (
    <Trend
      title="Runs by outcome"
      monthly={data.bucket === 'month'}
      rows={rows}
      series={[
        { label: statusLabel('succeeded'), color: 'var(--rb-status-succeeded-fg)' },
        { label: statusLabel('failed'), color: 'var(--rb-status-failed-fg)' },
        { label: statusLabel('cancelled'), color: 'var(--rb-status-cancelled-fg)' },
        { label: 'In progress', color: 'var(--rb-status-running-fg)' },
      ]}
    />
  );
}
export function CostsTrend({ data, filters }: { data: Series; filters: Filters }) {
  const monthly = data.bucket === 'month';
  if (!data.split)
    return (
      <Trend
        title="Cost over time"
        cost
        monthly={monthly}
        series={[{ label: 'Cost' }]}
        rows={data.points.map((p) => ({ date: p.date, values: [p.total_usd] }))}
      />
    );
  // Split responses are sparse. Use calendar dates as UTC coordinates so
  // daylight saving changes never add or remove a bucket.
  const keys = new Map(
    data.points.map((p) => [
      p.key,
      p.key === 'other'
        ? 'Other'
        : valueLabel(data.split ?? '', p.key ?? '', p.label ?? p.key ?? 'Unknown'),
    ]),
  );
  const ids = [...keys.keys()];
  const names = [...keys.values()];
  const series = ids.map((key, i) => ({
    label:
      names.indexOf(names[i]!) === names.lastIndexOf(names[i]!)
        ? names[i]!
        : names[i] + ' (' + key + ')',
  }));
  const buckets = new Map<string, number[]>();
  const cursor = new Date(filters.from);
  if (monthly) cursor.setUTCDate(1);
  while (cursor.getTime() <= Date.parse(filters.to)) {
    buckets.set(cursor.toISOString().slice(0, 10), Array(ids.length).fill(0));
    if (monthly) cursor.setUTCMonth(cursor.getUTCMonth() + 1);
    else cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  for (const point of data.points) {
    const values = buckets.get(monthly ? point.date.slice(0, 7) + '-01' : point.date);
    if (values) values[ids.indexOf(point.key)] = point.total_usd;
  }
  return (
    <Trend
      title="Cost over time"
      cost
      monthly={monthly}
      series={series}
      rows={ids.length ? [...buckets].map(([date, values]) => ({ date, values })) : []}
    />
  );
}
