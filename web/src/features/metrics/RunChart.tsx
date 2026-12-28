import { Link, useNavigate } from '@tanstack/react-router';
import { ChartFrame } from '../../ui/charts/ChartFrame';
import { DataTable } from '../../ui/lists/DataTable';
import { Export } from '../analytics/Reports';
import type { Metric } from './api';
import { displayValue } from './MetricChart';

const day = 86_400_000;

export function RunChart({
  metric,
  label,
  end,
  tz,
}: {
  metric: Metric;
  label: string;
  end: number;
  tz: string;
}) {
  const navigate = useNavigate();
  const runs = metric.points.map((p) => p.run!);
  const clock = new Intl.DateTimeFormat(undefined, {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const stamp = new Intl.DateTimeFormat(undefined, {
    timeZone: tz,
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  });
  const positions = runs.map((r) => 100 * (1 - (end - r.at_ms) / day));
  const labels = runs.map((r) => stamp.format(r.at_ms));
  const ticks = Array.from({ length: 5 }, (_, i) => clock.format(end - day + (i * day) / 4));
  const categories =
    metric.type === 'boolean'
      ? ['false', 'true']
      : metric.type === 'enum'
        ? [...new Set(runs.map((r) => String(r.value)))]
        : null;
  const values = runs.map((r) =>
    categories ? categories.indexOf(String(r.value)) : Number(r.value),
  );
  const low = categories ? 0 : Math.min(...values);
  const high = categories ? categories.length - 1 : Math.max(...values);
  const y = (i: number) => (low === high ? 50 : 95 - (90 * (values[i]! - low)) / (high - low));
  const columns = [
    'Time (UTC)',
    metric.type === 'duration' ? 'Value (ms)' : 'Value',
    'Run',
    'Version',
  ];
  const rows = runs.map((r) => [
    new Date(r.at_ms).toISOString(),
    typeof r.value === 'boolean' ? String(r.value) : r.value,
    r.execution_id,
    r.version,
  ]);
  return (
    <ChartFrame
      title={metric.title}
      label={label}
      summary={
        <>
          <p className="text-xs text-fg-muted">
            {metric.step_id}.{metric.output}
          </p>
          <p className="text-sm">
            <strong>Latest {displayValue(metric, runs.at(-1)!.value)}</strong> ·{' '}
            {runs.length < metric.count ? 'Showing latest ' + runs.length + ' of ' : ''}
            {metric.count} values
          </p>
        </>
      }
      rows={runs.map((r, i) => ({
        date: r.execution_id + ':' + r.step_run_id,
        values: [values[i]!],
      }))}
      timeline={{ positions, labels, ticks }}
      series={[{ label: 'Value' }]}
      domain={[low, high]}
      format={(v) => categories?.[v] ?? displayValue(metric, v)}
      onSelect={(id) => void navigate({ to: '/x/$exe', params: { exe: id.split(':')[0]! } })}
      legend={() => null}
      table={
        <DataTable
          label={label}
          className="mt-3"
          searchable={false}
          filters={<Export title={label} columns={columns} rows={rows} />}
          columns={['Time (' + tz + ')', 'Value', 'Run', 'Version']}
          rows={runs.map((r, i) => ({
            id: r.execution_id + ':' + r.step_run_id,
            values: rows[i]!,
            cells: [
              labels[i],
              displayValue(metric, r.value),
              <Link to="/x/$exe" params={{ exe: r.execution_id }} className="text-accent underline">
                {r.execution_id}
              </Link>,
              r.version,
            ],
          }))}
        />
      }
    >
      {(_, __, active) => (
        <g className="text-accent" fill="currentColor">
          {!categories && (
            <svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
              <polyline
                points={positions.map((x, i) => x + ',' + y(i)).join(' ')}
                stroke="currentColor"
                strokeWidth="1.5"
                vectorEffect="non-scaling-stroke"
                fill="none"
              />
            </svg>
          )}
          {positions.map((x, i) => (
            <circle
              key={i}
              cx={x + '%'}
              cy={y(i) + '%'}
              r={i === active ? 5 : runs.length > 90 ? 1.6 : 3}
            />
          ))}
        </g>
      )}
    </ChartFrame>
  );
}
