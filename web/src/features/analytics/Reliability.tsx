import { formatDuration } from '../../lib/format';
import { useAnalyticsBreakdown } from './api';
import type { ReportProps } from './Controls';
import { ReportTable, Result, type Column } from './Reports';

const stepColumns: Column[] = [
  ['runbook_label', 'Runbook'],
  ['step_failures', 'Failures'],
  ['step_runs', 'Step runs'],
  ['attempts', 'Attempts'],
];
const waitColumns: Column[] = [
  ['runbook_label', 'Runbook'],
  ['approval_wait_p50_ms', 'Median wait', formatDuration],
  ['step_runs', 'Step runs'],
  ['attempts', 'Attempts'],
];

export function Reliability({ org, filters }: ReportProps) {
  const failures = useAnalyticsBreakdown(org, filters, 'step', 'step_failures');
  const waits = useAnalyticsBreakdown(org, filters, 'step', 'approval_wait_p50_ms');
  return (
    <>
      <Result query={failures}>
        {(data) => (
          <ReportTable
            title="Step failures"
            dimension="Step"
            data={{ ...data, items: data.items.filter((item) => item.step_failures) }}
            columns={stepColumns}
          />
        )}
      </Result>
      <Result query={waits}>
        {(data) => (
          <ReportTable
            title="Longest approval waits"
            dimension="Step"
            data={{
              ...data,
              items: data.items.filter((item) => item.approval_wait_p50_ms != null),
            }}
            columns={waitColumns}
          />
        )}
      </Result>
    </>
  );
}
