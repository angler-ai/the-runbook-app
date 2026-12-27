import { ChartFrame, type ChartProps, type ChartRow } from './ChartFrame';

type LineProps = Omit<ChartProps, 'series' | 'rows'> & {
  rows: { date: string; value: number; min?: number; max?: number }[];
  /** All dates in order, including those without a measurement. */
  dates?: string[];
  percentage?: boolean;
};

function bounds(rows: ChartRow[]): [number, number] {
  const values = rows.flatMap((row) => row.values);
  if (!values.length) return [0, 1];
  const low = Math.min(...values),
    high = Math.max(...values);
  const pad = high === low ? Math.abs(high) * 0.1 || 1 : 0;
  return [low - pad, high + pad];
}

export function LineChart({ rows: points, dates, percentage = false, ...props }: LineProps) {
  const byDate = new Map(points.map((p) => [p.date, p]));
  const band = !percentage && points.some((p) => p.min !== undefined && p.max !== undefined);
  const rows = (dates ?? points.map((p) => p.date)).map((date) => {
    const point = byDate.get(date);
    return {
      date,
      values: !point
        ? []
        : band
          ? [point.value, point.min ?? point.value, point.max ?? point.value]
          : [point.value],
    };
  });
  const domain: [number, number] = percentage ? [0, 100] : bounds(rows);
  const [low, high] = domain;
  const y = (value: number) => 100 * (1 - (value - low) / (high - low));
  const series = percentage
    ? ['Percent true']
    : band
      ? ['Average', 'Minimum', 'Maximum']
      : ['Average'];
  // Draw each contiguous stretch separately so missing buckets stay blank.
  const segments: number[][] = [];
  rows.forEach((row, index) => {
    if (!row.values.length) return;
    if (!rows[index - 1]?.values.length) segments.push([]);
    segments.at(-1)!.push(index);
  });
  return (
    <ChartFrame
      {...props}
      rows={rows}
      domain={domain}
      series={series.map((label) => ({ label }))}
      legend={() => (
        <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
          <span className="h-0.5 w-4 bg-accent" />
          {series[0]}
          {band && (
            <>
              <span className="ml-2 h-3 w-4 rounded-xs bg-accent/20" />
              Minimum to maximum
            </>
          )}
        </div>
      )}
    >
      {(_id, step, active) => {
        const x = (index: number) => (index + 0.5) * step;
        const coords = (i: number, column: number) => x(i) + ',' + y(rows[i]!.values[column]!);
        return (
          <g className="text-accent" fill="currentColor">
            <svg
              width="100%"
              height="100%"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              overflow="visible"
            >
              {segments.map(
                (indices) =>
                  indices.length > 1 && (
                    <g key={indices[0]}>
                      {band && (
                        <polygon
                          fillOpacity=".18"
                          points={[
                            ...indices.map((i) => coords(i, 1)),
                            ...indices
                              .slice()
                              .reverse()
                              .map((i) => coords(i, 2)),
                          ].join(' ')}
                        />
                      )}
                      <polyline
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        vectorEffect="non-scaling-stroke"
                        points={indices.map((i) => coords(i, 0)).join(' ')}
                      />
                    </g>
                  ),
              )}
            </svg>
            {rows.map(
              ({ date, values }, i) =>
                values.length > 0 && (
                  <g key={date}>
                    {band && !rows[i - 1]?.values.length && !rows[i + 1]?.values.length && (
                      <line
                        x1={x(i) + '%'}
                        x2={x(i) + '%'}
                        y1={y(values[1]!) + '%'}
                        y2={y(values[2]!) + '%'}
                        stroke="currentColor"
                        strokeWidth="6"
                        strokeOpacity=".3"
                      />
                    )}
                    <circle
                      cx={x(i) + '%'}
                      cy={y(values[0]!) + '%'}
                      r={i === active ? 5 : rows.length > 90 ? 1.5 : 3}
                    />
                  </g>
                ),
            )}
          </g>
        );
      }}
    </ChartFrame>
  );
}
