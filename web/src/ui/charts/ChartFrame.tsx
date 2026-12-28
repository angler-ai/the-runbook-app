import { FramedCard } from '../../ui/layout/FramedCard';
import { useId, useState, useEffect, type ReactNode } from 'react';
import type { ChartSeries } from './ChartLegend';
import { DataTable } from '../lists/DataTable';

export interface ChartRow {
  date: string;
  /** An empty array reserves a gap in the calendar. */
  values: number[];
}
export interface ChartProps {
  summary?: ReactNode;
  table?: ReactNode;
  onSelect?: (date: string) => void;
  title: string;
  label?: string;
  rows: ChartRow[];
  series: ChartSeries[];
  /** Continuous time coordinates in percent, including gaps between runs. */
  timeline?: { positions: number[]; ticks: string[]; labels: string[] };
  monthly?: boolean;
  /** Non-calendar categories already carry their axis labels. */
  category?: string;
  format?: (n: number) => string;
  exportAction?: ReactNode;
}
function axisDate(date: string, monthly: boolean) {
  return new Date(date).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'short',
    ...(monthly ? { year: 'numeric' } : { day: 'numeric' }),
  });
}
export function ChartFrame({
  summary,
  table,
  legend,
  children,
  domain,
  onSelect,
  title,
  label,
  rows,
  series,
  timeline,
  monthly = false,
  category,
  format = (n) => n.toLocaleString(),
  exportAction,
}: ChartProps & {
  domain: [number, number];
  legend: (id: string) => ReactNode;
  children: (id: string, step: number, active?: number) => ReactNode;
}) {
  const id = useId();
  const [activeDate, setActiveDate] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const [plot, setPlot] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!plot || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(plot);
    return () => observer.disconnect();
  }, [plot]);
  const first = rows.findIndex((row) => row.values.length);
  if (first < 0) return <p className="text-sm text-fg-muted">No data for this period.</p>;
  const step = 100 / rows.length;
  const edge = (index: number) => {
    if (!timeline) return index * step;
    if (index === 0) return 0;
    if (index === rows.length) return 100;
    return (timeline.positions[index - 1]! + timeline.positions[index]!) / 2;
  };
  const active = rows.findIndex((row) => row.date === activeDate && row.values.length > 0);
  const current = rows[active];
  const count = Math.min(rows.length, Math.max(1, Math.floor(width / (monthly ? 68 : 48))));
  const ticks = Array.from({ length: count }, (_, i) =>
    Math.round((i * (rows.length - 1)) / Math.max(1, count - 1)),
  );
  return (
    <FramedCard
      title={title}
      label={label}
      headingLevel={3}
      className="flex flex-col"
      bodyClassName="grid min-w-0 flex-1 content-start gap-3 p-4"
    >
      {summary}
      <div className="grid grid-cols-[auto_1fr] gap-x-2 pt-2 text-xs tabular-nums text-fg-muted">
        <div className="flex h-40 flex-col items-end justify-between leading-none">
          <span className="-translate-y-1/2">{format(domain[1])}</span>
          <span className="translate-y-1/2">{format(domain[0])}</span>
        </div>
        <div ref={setPlot} className="relative min-w-0">
          <svg
            aria-hidden="true"
            className="block h-40 w-full overflow-visible border-b border-border-strong"
          >
            {[0, 50].map((y) => (
              <line key={y} y1={y + '%'} y2={y + '%'} x2="100%" stroke="var(--rb-color-border)" />
            ))}
            {children(id, step, current ? active : undefined)}
          </svg>
          <div
            className="absolute inset-x-0 top-0 flex h-40"
            role="group"
            aria-label={(label ?? title) + ' (use left and right arrows)'}
          >
            {rows.map(({ date, values }, index) =>
              !values.length ? null : (
                <button
                  type="button"
                  key={date}
                  style={{ left: edge(index) + '%', width: edge(index + 1) - edge(index) + '%' }}
                  className="absolute inset-y-0 min-w-0 focus-visible:outline-2 focus-visible:outline-accent"
                  tabIndex={index === first ? 0 : -1}
                  aria-label={
                    (timeline?.labels[index] ?? date) +
                    ', ' +
                    series.map(({ label }, i) => label + ' ' + format(values[i]!)).join(', ')
                  }
                  onMouseEnter={() => setActiveDate(date)}
                  onMouseLeave={() => setActiveDate(undefined)}
                  onFocus={() => setActiveDate(date)}
                  onBlur={() => setActiveDate(undefined)}
                  onClick={() => {
                    setActiveDate(date);
                    onSelect?.(date);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') setActiveDate(undefined);
                    const target =
                      event.key === 'ArrowRight'
                        ? event.currentTarget.nextElementSibling
                        : event.key === 'ArrowLeft'
                          ? event.currentTarget.previousElementSibling
                          : null;
                    if (target instanceof HTMLElement) {
                      event.preventDefault();
                      target.focus();
                    }
                  }}
                />
              ),
            )}
          </div>
          {current && (
            <div
              role="tooltip"
              className={
                'pointer-events-none absolute top-0 z-10 max-w-full rounded-md border border-border bg-surface p-2 text-fg shadow-sm ' +
                (active < rows.length / 2 ? 'right-0' : 'left-0')
              }
            >
              <strong>{timeline?.labels[active] ?? current.date}</strong>
              {series.map(({ label }, i) => (
                <div className="flex justify-between gap-3" key={i}>
                  <span className="truncate">{label}</span> {format(current.values[i]!)}
                </div>
              ))}
            </div>
          )}
          <div
            className={
              !timeline && count === rows.length
                ? 'mt-2 flex justify-around'
                : 'mt-2 flex justify-between'
            }
          >
            {timeline
              ? timeline.ticks.map((tick, i) => <span key={i}>{tick}</span>)
              : ticks.map((i) => (
                  <span
                    className={count === rows.length ? 'flex-1 text-center' : undefined}
                    key={i}
                  >
                    {category ? rows[i]!.date : axisDate(rows[i]!.date, monthly)}
                  </span>
                ))}
          </div>
        </div>
      </div>
      {legend(id)}
      <details className="min-w-0" onToggle={(e) => setExpanded(e.currentTarget.open)}>
        <summary className="cursor-pointer text-xs text-fg-muted hover:text-fg">Show data</summary>
        {expanded &&
          (table ?? (
            <DataTable
              label={label ?? title}
              searchable={false}
              filters={exportAction}
              className="mt-3"
              columns={[category ?? 'Date', ...series.map((s) => s.label)]}
              rows={rows
                .filter((row) => row.values.length)
                .map(({ date, values }) => ({
                  id: date,
                  cells: [date, ...values.map(format)],
                  values: [date, ...values],
                }))}
            />
          ))}
      </details>
    </FramedCard>
  );
}
