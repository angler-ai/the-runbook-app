import { StepBar, type StepBarState, type StepStatus } from '../../ui/status';
import { progressOf, type RunDocument } from './model';

const state: Record<StepStatus, StepBarState> = {
  succeeded: 'done',
  failed: 'failed',
  timed_out: 'failed',
  expired: 'failed',
  claimed: 'running',
  ready: 'running',
  waiting: 'waiting',
  skipped: 'skipped',
  cancelled: 'skipped',
  pending: 'pending',
};

export function RunProgress({ header }: { header: RunDocument['header'] }) {
  const progress = progressOf(header);
  const steps = header.steps.map((step) =>
    step.status === 'ready' && header.status === 'waiting' ? 'waiting' : state[step.status],
  );
  if (!steps.length) return null;
  // Only reached steps have records. For a short run show the remaining slots too.
  if (progress && progress.total <= 12) {
    while (steps.length < progress.total)
      steps.push(
        header.status === 'failed' || header.status === 'cancelled' ? 'skipped' : 'pending',
      );
  }
  return (
    <span className="inline-flex items-center gap-2 text-xs text-fg-muted tabular-nums">
      <StepBar
        steps={steps}
        label={
          progress
            ? `${progress.done} of ${progress.total} steps done`
            : `${steps.filter((step) => step === 'done').length} of ${steps.length} recorded steps done`
        }
      />
      {progress && (
        <span>
          {progress.done}/{progress.total}
        </span>
      )}
    </span>
  );
}
