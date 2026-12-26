import { useAnalyticsBreakdown, useAnalyticsSeries } from './api';
import { labels, type ReportProps } from './Controls';
import { ReportTable, Result, costColumns } from './Reports';
import { CostsTrend } from './Trends';

export function Costs({ org, filters, search }: ReportProps) {
  const split = search.split ?? 'runner_group';
  const series = useAnalyticsSeries(org, filters, search.bucket ?? 'day', split);
  const query = useAnalyticsBreakdown(org, filters, split);
  return (
    <>
      <Result query={series}>{(data) => <CostsTrend data={data} filters={filters} />}</Result>
      <Result query={query}>
        {(data) => (
          <ReportTable
            title={'Cost by ' + labels[split].toLowerCase()}
            dimension={labels[split]}
            data={data}
            columns={costColumns}
          />
        )}
      </Result>
    </>
  );
}
