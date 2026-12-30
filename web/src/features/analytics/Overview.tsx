import { formatDuration } from '../../lib/format';
import { useAnalyticsSeries, type Summary } from './api';
import type { ReportProps } from './Controls';
import { money, percent } from './format';
import { Result, Tiles } from './Reports';
import { CostsTrend, Outcomes } from './Trends';

export function Overview({ org, filters, summary, search }: ReportProps & { summary: Summary }) {
  const series = useAnalyticsSeries(org, filters, search.bucket ?? 'day');
  // ISO date-only strings parse at UTC midnight. Count inclusive calendar days
  // independently of clock changes in the reporting zone.
  const start = Date.parse(summary.from);
  const period = Date.parse(summary.to) - start + 86_400_000;
  const hasPrior = summary.data_since && Date.parse(summary.data_since) <= start - period;
  function metric(
    title: string,
    key: keyof Summary['current'],
    format = (v: number) => v.toLocaleString(),
  ) {
    const current = summary.current[key];
    const previous = summary.previous[key];
    return {
      title,
      value: current == null ? '–' : format(current),
      detail:
        !hasPrior || previous == null
          ? 'No prior data'
          : 'Previous ' +
            format(previous) +
            (previous === 0 || current == null
              ? ''
              : ' (' +
                new Intl.NumberFormat(undefined, {
                  style: 'percent',
                  signDisplay: 'exceptZero',
                  maximumFractionDigits: 1,
                }).format((current - previous) / previous) +
                ')'),
    };
  }
  return (
    <>
      <Tiles
        items={[
          metric('Runs', 'runs'),
          metric('Success rate', 'success_rate', percent),
          metric('Median duration', 'duration_p50_ms', formatDuration),
          metric('Total cost', 'total_usd', money),
          ...(summary.current.assistant_usd == null
            ? []
            : [metric('Assistant', 'assistant_usd', money)]),
          ...(summary.current.summaries_usd == null
            ? []
            : [metric('Summaries', 'summaries_usd', money)]),
          metric('Cost per run', 'cost_per_run_usd', money),
        ]}
      />
      <Result query={series}>
        {(data) => (
          <div className="grid min-w-0 gap-4 xl:grid-cols-2">
            <Outcomes data={data} />
            <CostsTrend data={data} filters={filters} />
          </div>
        )}
      </Result>
    </>
  );
}
