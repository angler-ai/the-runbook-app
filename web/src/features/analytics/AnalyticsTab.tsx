import { CostDelivery } from './CostDelivery';
import { MatchingRuns } from '../analytics/MatchingRuns';
import {
  segmentedList,
  segmentedItem,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '../../ui/primitives/tabs';
import { EmptyState } from '../../ui/layout';
import { analyticsFilters, validateAnalyticsSearch, views, type AnalyticsSearch } from './filters';
import { useAnalyticsSummary } from './api';
import { Controls } from './Controls';
import { Notes, Result } from './Reports';
import { Overview } from './Overview';
import { Runbooks } from './Runbooks';
import { Costs } from './Costs';
import { Reliability } from './Reliability';
import { SummarizeButton, SummaryCard } from '../summaries/Summary';
import { useSummary } from '../summaries/useSummary';

export function AnalyticsTab({
  org,
  search: raw,
  onChange,
}: {
  org: string;
  search: AnalyticsSearch;
  onChange: (next: AnalyticsSearch) => void;
}) {
  const search = validateAnalyticsSearch(raw);
  const filters = analyticsFilters(search);
  const query = useAnalyticsSummary(org, filters);
  const summary = useSummary({ kind: 'analytics', filters });
  const props = { search, org, filters, onChange };
  return (
    <MatchingRuns org={org} filters={filters} search={search} onChange={onChange}>
      <Tabs
        value={search.view ?? 'overview'}
        onValueChange={(view) => onChange({ ...search, view: view as AnalyticsSearch['view'] })}
      >
        <TabsList className={segmentedList + ' mb-4'} aria-label="Analytics views">
          {views.map((view) => (
            <TabsTrigger key={view} value={view} className={segmentedItem}>
              {view[0]!.toUpperCase() + view.slice(1)}
            </TabsTrigger>
          ))}
        </TabsList>
        <Controls {...props} />
        <div className="mt-2 flex flex-wrap gap-2">
          <SummarizeButton state={summary} />
          <CostDelivery key={org} org={org} />
        </div>
        <SummaryCard state={summary} className="mt-4" />
        <div className="mt-4">
          <Result query={query}>
            {(summary) => (
              <>
                {!summary.current.runs && !summary.current.total_usd ? (
                  <EmptyState
                    title="No activity in this period"
                    description="Try another period or clear a filter."
                  />
                ) : (
                  <>
                    <TabsContent className="grid gap-4 pt-0" value="overview">
                      <Overview {...props} summary={summary} />
                    </TabsContent>
                    <TabsContent className="grid gap-4 pt-0" value="runbooks">
                      <Runbooks {...props} />
                    </TabsContent>
                    <TabsContent className="grid gap-4 pt-0" value="costs">
                      <Costs {...props} />
                    </TabsContent>
                    <TabsContent className="grid gap-4 pt-0" value="reliability">
                      <Reliability {...props} />
                    </TabsContent>
                  </>
                )}
                <div className="mt-4">
                  <Notes summary={summary} />
                </div>
              </>
            )}
          </Result>
        </div>
      </Tabs>
    </MatchingRuns>
  );
}
