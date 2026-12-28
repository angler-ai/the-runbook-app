import { ChartFrame, type ChartProps } from './ChartFrame';
import { ChartLegend, Swatches } from './ChartLegend';
export type { ChartRow } from './ChartFrame';

export function BarChart(props: ChartProps) {
  const { rows, series } = props;
  const maximum = Math.max(...rows.map((row) => row.values.reduce((sum, v) => sum + v, 0))) || 1;
  const unit = 10 ** Math.floor(Math.log10(maximum));
  const peak = Math.ceil(maximum / unit) * unit;
  return (
    <ChartFrame
      {...props}
      domain={[0, peak]}
      legend={(id) => <ChartLegend series={series} id={id} />}
    >
      {(id, step, active) => (
        <>
          <Swatches series={series} id={id} />
          {rows.map(({ date, values }, index) => {
            let total = 0;
            return (
              <g key={date} opacity={active !== undefined && active !== index ? 0.55 : 1}>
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
        </>
      )}
    </ChartFrame>
  );
}
