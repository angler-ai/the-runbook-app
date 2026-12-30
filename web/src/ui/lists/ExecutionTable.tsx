import { useState, type ReactNode } from 'react';
import type { components } from '../../api/schema';
import { cn } from '../primitives/cn';
import { DataTable } from './DataTable';
import { EmptyState } from '../layout/EmptyState';
import { StatusPill } from '../status/StatusPill';
import { ActorBadge } from '../status/ActorBadge';
import { MonoRef } from '../status/MonoRef';
import { formatRelativeTime, formatDuration } from '../../lib/format';
import { PlayCircle } from 'lucide-react';

export type ExecutionView = components['schemas']['ExecutionView'] & {
  actor?: components['schemas']['ActorRef'] | null;
  /** Review C5: the runbook's display title, when the caller knows it. */
  runbook_title?: string | null;
};

type Row = Pick<ExecutionView, 'id' | 'title' | 'status' | 'started_at_ms'> &
  Partial<ExecutionView>;
export interface ExecutionTableProps<T extends Row = ExecutionView> {
  compact?: boolean;
  executions: T[];
  renderTitle?: (execution: T) => ReactNode;
  filters?: ReactNode;
  statusContent?: ReactNode;
  onSelectExecution?: (execution: T) => void;
  onLoadMore?: () => void;
  hasMore?: boolean;
  isLoadingMore?: boolean;
  emptyState?: ReactNode;
  now?: number;
  className?: string;
  /** A user id as the person's name (the directory); the id otherwise. */
  nameOf?: (userId: string) => string;
}

type ActorRef = components['schemas']['ActorRef'];

/** The label of a run a trigger started (`Schedule nightly`). */
export function triggerLabel(createdBy: string | null | undefined): string | undefined {
  const match = /^(schedule|webhook):(.+)$/.exec(createdBy ?? '');
  if (!match) return undefined;
  return `${match[1] === 'schedule' ? 'Schedule' : 'Webhook'} ${match[2]}`;
}

/** A run's `created_by` principal as an actor for its badge. */
export function startedBy(
  createdBy: string | null | undefined,
  nameOf?: (userId: string) => string,
): ActorRef | null {
  if (!createdBy) return null;
  const [kind, rest] = createdBy.includes(':')
    ? [createdBy.slice(0, createdBy.indexOf(':')), createdBy.slice(createdBy.indexOf(':') + 1)]
    : ['', createdBy];
  if (kind === 'human' || kind === 'user' || (!kind && rest.startsWith('usr_'))) {
    return { kind: 'human', user_id: rest };
  }
  if (kind === 'agent') {
    const sponsor = nameOf?.(rest) ?? rest;
    return {
      kind: 'agent',
      name: `Agent for ${sponsor}`,
      principal_id: rest,
      session_id: 'default',
    };
  }
  if (kind === 'service') {
    return { kind: 'agent', name: 'Service token', principal_id: rest, session_id: 'default' };
  }
  // LANG9b: a run its runbook's schedule or webhook trigger started.
  if (kind === 'schedule' || kind === 'webhook') return { kind: 'system' };
  if (createdBy === 'system' || rest.startsWith('sys_')) return { kind: 'system' };
  return { kind: 'agent', name: createdBy, principal_id: createdBy, session_id: 'default' };
}

export function ExecutionTable<T extends Row>({
  compact,
  executions,
  renderTitle,
  filters,
  statusContent,
  onSelectExecution,
  onLoadMore,
  hasMore = false,
  isLoadingMore = false,
  emptyState,
  now: propNow,
  className,
  nameOf,
}: ExecutionTableProps<T>) {
  const [mountedNow] = useState(() => Date.now());
  const now = propNow ?? mountedNow;

  return (
    <DataTable
      label="Runs"
      className={className}
      // The run filters already search every run, not only the loaded ones.
      searchable={!filters}
      statusContent={statusContent}
      numericColumns={['Duration']}
      filters={filters}
      columns={
        compact
          ? ['Run', 'Runbook', 'Status', 'Started']
          : ['Run', 'Runbook', 'Status', 'Started by', 'Started', 'Duration']
      }
      emptyState={
        emptyState ?? (
          <EmptyState
            icon={PlayCircle}
            title="No executions found"
            description="Adjust the filters or start a run from a runbook."
          />
        )
      }
      cursor={onLoadMore ? { hasMore, loading: isLoadingMore, loadMore: onLoadMore } : undefined}
      rows={executions.map((exe) => {
        const runbookRef = exe.runbook_title || exe.runbook_slug || exe.runbook_id || 'runbook';
        const duration = exe.started_at_ms
          ? exe.completed_at_ms
            ? exe.completed_at_ms - exe.started_at_ms
            : ['running', 'waiting', 'paused'].includes(exe.status)
              ? Math.max(0, now - exe.started_at_ms)
              : undefined
          : undefined;
        const actorRef = exe.actor ?? startedBy(exe.created_by, nameOf);
        const actorName =
          actorRef?.kind === 'human' ? nameOf?.(actorRef.user_id) : triggerLabel(exe.created_by);
        const visible = <V,>(values: V[]) =>
          compact ? values.filter((_, i) => i !== 3 && i !== 5) : values;
        return {
          id: exe.id,
          values: visible([
            `${exe.title} ${exe.id}`,
            runbookRef,
            exe.status,
            actorName,
            exe.started_at_ms,
            duration,
          ]),
          cells: visible([
            <div className="grid min-w-0 gap-0.5 md:min-w-44">
              {renderTitle ? (
                renderTitle(exe)
              ) : onSelectExecution ? (
                <button
                  type="button"
                  onClick={() => onSelectExecution(exe)}
                  className="text-left font-semibold text-fg hover:underline"
                >
                  {exe.title}
                </button>
              ) : (
                <span className="font-semibold">{exe.title}</span>
              )}
              <MonoRef
                title={exe.id}
                className={cn('truncate text-fg-muted', !compact && 'max-md:sr-only')}
              >
                {exe.id}
              </MonoRef>
            </div>,
            <span className="flex min-w-0 md:min-w-28 items-center gap-1.5 text-sm text-fg-muted">
              <span title={runbookRef} className="line-clamp-2 wrap-anywhere">
                {runbookRef}
              </span>
              {exe.runbook_version != null && (
                <span className="rounded border border-border bg-surface-raised px-1.5 font-mono text-2xs text-fg-muted">
                  v{exe.runbook_version}
                </span>
              )}
            </span>,
            <StatusPill status={exe.status} />,
            actorRef ? (
              <ActorBadge
                actor={actorRef}
                name={actorName}
                className="max-w-36 [&>span]:truncate"
              />
            ) : (
              '—'
            ),
            <span className="whitespace-nowrap text-sm text-fg-muted">
              {exe.started_at_ms
                ? compact
                  ? new Date(exe.started_at_ms).toLocaleString()
                  : formatRelativeTime(exe.started_at_ms, now)
                : '—'}
            </span>,
            <span className="whitespace-nowrap text-sm text-fg-muted">
              {duration === undefined ? '—' : formatDuration(duration)}
            </span>,
          ]),
        };
      })}
    />
  );
}
