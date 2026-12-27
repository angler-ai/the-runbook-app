import { FramedCard } from '../../ui/layout/FramedCard';
import { useId, useState, useEffect, type ReactNode } from 'react';
import { ChartLegend, Swatches, type ChartSeries } from './ChartLegend';
import { DataTable } from '../lists/DataTable';

export interface ChartRow {
  date: string;
  values: number[];
}
interface Props {
  onSelect?: (date: string) => void;
  title: string;
  rows: ChartRow[];
  series: ChartSeries[];
  monthly?: boolean;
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
export function BarChart({
  onSelect,
  title,
  rows,
  series,
  monthly = false,
  format = (n) => n.toLocaleString(),
  exportAction,
}: Props) {
  const id = useId();
  const [active, setActive] = useState<number>();
  const [expanded, setExpanded] = useState(false);
  const [plot, setPlot] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!plot || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(plot);
    return () => observer.disconnect();
  }, [plot]);
  if (!rows.length) return <p className="text-sm text-fg-muted">No data for this period.</p>;
  const maximum = Math.max(...rows.map((row) => row.values.reduce((sum, v) => sum + v, 0))) || 1;
  const unit = 10 ** Math.floor(Math.log10(maximum));
  const peak = Math.ceil(maximum / unit) * unit;
  const step = 100 / rows.length;
  const current = active === undefined ? undefined : rows[active];
  const count = Math.min(rows.length, Math.max(1, Math.floor(width / (monthly ? 68 : 48))));
  const ticks = Array.from({ length: count }, (_, i) =>
    Math.round((i * (rows.length - 1)) / Math.max(1, count - 1)),
  );
  return (
    <FramedCard
      title={title}
      headingLevel={3}
      className="flex flex-col"
      bodyClassName="grid min-w-0 flex-1 content-start gap-3 p-4"
    >
      <div className="grid grid-cols-[auto_1fr] gap-x-2 pt-2 text-xs tabular-nums text-fg-muted">
        <div className="flex h-40 flex-col items-end justify-between leading-none">
          <span className="-translate-y-1/2">{format(peak)}</span>
          <span className="translate-y-1/2">{format(0)}</span>
        </div>
        <div ref={setPlot} className="relative min-w-0">
          <svg aria-hidden="true" className="block h-40 w-full border-b border-border-strong">
            <Swatches series={series} id={id} />
            {[0, 50].map((y) => (
              <line key={y} y1={y + '%'} y2={y + '%'} x2="100%" stroke="var(--rb-color-border)" />
            ))}
            {rows.map(({ date, values }, index) => {
              let total = 0;
              return (
                <g key={date} opacity={current && active !== index ? 0.55 : 1}>
                  {values.map((value, i) => {
                    total += value;
                    const width = `min(20px, ${step * 0.7}%)`;
                    return (
                      <rect
                        key={i}
                        style={{ x: `calc(${(index + 0.5) * step}% - ${width} / 2)`, width }}
                        y={100 - (total / peak) * 100 + '%'}
                        height={(value / peak) * 100 + '%'}
                        fill={`url(#${id + i})`}
                      />
                    );
                  })}
                </g>
              );
            })}
          </svg>
          <div
            className="absolute inset-x-0 top-0 flex h-40"
            role="group"
            aria-label={title + ' (use left and right arrows)'}
          >
            {rows.map(({ date, values }, index) => (
              <button
                type="button"
                key={date}
                className="min-w-0 flex-1 focus-visible:outline-2 focus-visible:outline-accent"
                tabIndex={index === 0 ? 0 : -1}
                aria-label={
                  date +
                  ', ' +
                  series.map(({ label }, i) => label + ' ' + format(values[i]!)).join(', ')
                }
                onMouseEnter={() => setActive(index)}
                onMouseLeave={() => setActive(undefined)}
                onFocus={() => setActive(index)}
                onBlur={() => setActive(undefined)}
                onClick={() => {
                  setActive(index);
                  onSelect?.(date);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setActive(undefined);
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
            ))}
          </div>
          {current && (
            <div
              role="tooltip"
              className={
                'pointer-events-none absolute top-0 z-10 max-w-full rounded-md border border-border bg-surface p-2 text-fg shadow-sm ' +
                (active! < rows.length / 2 ? 'right-0' : 'left-0')
              }
            >
              <strong>{current.date}</strong>
              {series.map(({ label }, i) => (
                <div className="flex justify-between gap-3" key={i}>
                  <span className="truncate">{label}</span> {format(current.values[i]!)}
                </div>
              ))}
            </div>
          )}
          <div
            className={
              count === rows.length ? 'mt-2 flex justify-around' : 'mt-2 flex justify-between'
            }
          >
            {ticks.map((i) => (
              <span className={count === rows.length ? 'flex-1 text-center' : undefined} key={i}>
                {axisDate(rows[i]!.date, monthly)}
              </span>
            ))}
          </div>
        </div>
      </div>
      <ChartLegend series={series} id={id} />
      <details className="min-w-0" onToggle={(e) => setExpanded(e.currentTarget.open)}>
        <summary className="cursor-pointer text-xs text-fg-muted hover:text-fg">Show data</summary>
        {expanded && (
          <DataTable
            label={title}
            searchable={false}
            filters={exportAction}
            className="mt-3"
            columns={['Date', ...series.map((s) => s.label)]}
            rows={rows.map(({ date, values }) => ({
              id: date,
              cells: [date, ...values.map(format)],
              values: [date, ...values],
            }))}
          />
        )}
      </details>
    </FramedCard>
  );
}
