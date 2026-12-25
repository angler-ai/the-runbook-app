import { useAnalyticsBreakdown, useAnalyticsSeries } from './api';
import { labels, selectClass, type ReportProps } from './Controls';
import { splits, type Split } from './filters';
import { ReportTable, Result, costColumns } from './Reports';
import { CostsTrend } from './Trends';

export function Costs({ org, filters, search, onChange }: ReportProps) {
  const split = search.split ?? 'runner_group';
  const series = useAnalyticsSeries(org, filters, search.bucket ?? 'day', split);
  const query = useAnalyticsBreakdown(org, filters, split);
  return (
    <>
      <label className="flex w-fit items-center gap-2 whitespace-nowrap text-sm">
        Split by
        <select
          className={selectClass}
          value={split}
          onChange={(e) => onChange({ ...search, split: e.target.value as Split })}
        >
          {splits.map((key) => (
            <option key={key} value={key}>
              {labels[key]}
            </option>
          ))}
        </select>
      </label>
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
