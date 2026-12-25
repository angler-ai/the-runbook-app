export interface ChartSeries {
  label: string;
  color?: string;
}
const palette = [
  'var(--rb-color-accent)',
  'var(--rb-color-accent-secondary-text)',
  'var(--rb-color-warning)',
  '#a855f7',
  '#0284c7',
  '#db2777',
  '#65a30d',
  '#ea580c',
  'var(--rb-color-text-muted)',
];

// The swatches repeat each bar's hatch and bottom-to-top stacking order.
export function Swatches({ series, id }: { series: ChartSeries[]; id: string }) {
  return (
    <defs>
      {series.map(({ color }, i) => (
        <pattern
          key={i}
          id={id + i}
          width="6"
          height="6"
          patternUnits="userSpaceOnUse"
          patternTransform={`rotate(${(i % 4) * 45})`}
        >
          <rect width="6" height="6" fill={color ?? palette[i]} />
          {i > 0 &&
            (i < 5 ? (
              <path d="M0 2h6" stroke="var(--rb-color-surface)" strokeOpacity=".5" />
            ) : (
              <path
                d="M1 3h4 M3 1v4"
                stroke="var(--rb-color-surface)"
                strokeOpacity=".65"
                strokeDasharray={i < 7 ? '1 1' : undefined}
              />
            ))}
        </pattern>
      ))}
    </defs>
  );
}
export function ChartLegend({ series, id }: { series: ChartSeries[]; id: string }) {
  if (series.length < 2) return null;
  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-muted">
      {series.map(({ label }, i) => (
        <li key={i} className="flex items-center gap-1.5 break-all">
          <svg aria-hidden="true" className="size-3 shrink-0 rounded-xs">
            <rect width="100%" height="100%" fill={`url(#${id + i})`} />
          </svg>
          {label}
        </li>
      ))}
    </ul>
  );
}
