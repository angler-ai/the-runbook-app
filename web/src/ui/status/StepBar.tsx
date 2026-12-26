import { cn } from '../primitives/cn';

export type StepBarState = 'done' | 'failed' | 'running' | 'waiting' | 'pending' | 'skipped';

const fills: Record<StepBarState, string> = {
  done: 'bg-mint',
  failed: 'bg-danger',
  running: 'bg-accent',
  waiting: 'bg-warning',
  pending: 'bg-surface-raised inset-ring inset-ring-edge',
  skipped: 'bg-surface-raised inset-ring inset-ring-edge',
};

function segments(steps: readonly StepBarState[]) {
  if (steps.length <= 12) return steps.map((state) => ({ state, count: 1 }));
  const counts = new Map<StepBarState, number>();
  for (const state of steps) counts.set(state, (counts.get(state) ?? 0) + 1);
  return Array.from(counts, ([state, count]) => ({ state, count }));
}

export function StepBar({
  steps,
  label,
  className,
}: {
  steps: readonly StepBarState[];
  label: string;
  className?: string;
}) {
  if (!steps.length) return null;
  return (
    <span
      role="img"
      aria-label={label}
      data-slot="step-bar"
      className={cn('flex w-[76px] gap-0.5', className)}
    >
      {segments(steps).map(({ state, count }, index) => (
        <span
          key={index}
          data-state={state}
          className={cn('h-[5px] min-w-0.5 basis-0 rounded-[2px]', fills[state])}
          style={{ flexGrow: count }}
        />
      ))}
    </span>
  );
}
