import { useAnalyticsBreakdown } from './api';
import type { ReportProps } from './Controls';
import { ReportTable, Result, runColumns } from './Reports';

export function Runbooks({ org, filters }: ReportProps) {
  const query = useAnalyticsBreakdown(org, filters, 'runbook', 'runs');
  return (
    <Result query={query}>
      {(data) => (
        <ReportTable title="Runs by runbook" dimension="Runbook" data={data} columns={runColumns} />
      )}
    </Result>
  );
}
