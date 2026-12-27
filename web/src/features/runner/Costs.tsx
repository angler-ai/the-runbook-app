import { MatchingRuns } from '../analytics/MatchingRuns';
import { useNavigate, useSearch } from '@tanstack/react-router';
import { useAnalyticsBreakdown, useAnalyticsSeries, useAnalyticsSummary } from '../analytics/api';
import { Controls, labels } from '../analytics/Controls';
import {
  analyticsFilters,
  validateAnalyticsSearch,
  dateRange,
  type AnalyticsSearch,
} from '../analytics/filters';
import { money } from '../analytics/format';
import { costColumns, Notes, ReportTable, Result, Tiles } from '../analytics/Reports';
import { CostsTrend } from '../analytics/Trends';

export function Costs({ org, group }: { org: string; group: string }) {
  const { project, projects, ...rest } = useSearch({
    from: '/_authenticated/runner/$runner/costs',
  });
  const navigate = useNavigate();
  const search = validateAnalyticsSearch({
    ...rest,
    project: projects,
    runner_group: undefined,
    view: undefined,
  });
  const filters = { ...analyticsFilters(search), runner_group: [group] };
  const split = search.split ?? 'runbook';
  const bucket = search.bucket ?? 'day';
  const summary = useAnalyticsSummary(org, filters);
  const current = useAnalyticsSummary(org, { ...filters, ...dateRange('this') });
  const previous = useAnalyticsSummary(org, { ...filters, ...dateRange('last') });
  const series = useAnalyticsSeries(org, filters, bucket, split);
  const table = useAnalyticsBreakdown(org, filters, split);
  function onChange({ project: ids, ...next }: AnalyticsSearch) {
    void navigate({
      to: '/runner/$runner/costs',
      params: { runner: group },
      search: { ...next, projects: ids, project },
    });
  }
  return (
    <MatchingRuns org={org} filters={filters} search={search} onChange={onChange}>
      <div className="grid min-w-0 gap-4">
        <Controls runner org={org} filters={filters} search={search} onChange={onChange} />
        <Result query={summary}>
          {(data) => (
            <>
              <Result query={current}>
                {(thisMonth) => (
                  <Result query={previous}>
                    {(lastMonth) => (
                      <Tiles
                        items={[
                          { title: 'This month', value: money(thisMonth.current.total_usd) },
                          { title: 'Last month', value: money(lastMonth.current.total_usd) },
                          {
                            title: 'Average per run',
                            value:
                              data.current.cost_per_run_usd == null
                                ? '–'
                                : money(data.current.cost_per_run_usd),
                            detail: 'Selected period',
                          },
                        ]}
                      />
                    )}
                  </Result>
                )}
              </Result>
              <Result query={series}>
                {(points) => <CostsTrend data={points} filters={filters} />}
              </Result>
              <Result query={table}>
                {(rows) => (
                  <ReportTable
                    title={'Cost by ' + labels[split].toLowerCase()}
                    dimension={labels[split]}
                    columns={costColumns}
                    data={rows}
                  />
                )}
              </Result>
              <Notes summary={data} />
            </>
          )}
        </Result>
      </div>
    </MatchingRuns>
  );
}
