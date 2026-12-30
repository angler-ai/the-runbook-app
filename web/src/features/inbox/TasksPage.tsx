import { WaitingReviews } from '../functions/WaitingReviews';
import { RunnerNotices } from '../runner/Notices';
import { Link } from '@tanstack/react-router';
import { ApiError } from '../../api/client';
import { ErrorState, PageHeader, Skeleton } from '../../ui/layout';
import { InboxList } from '../../ui/lists';
import { useOrgContext } from '../context/OrgContext';
import { useDirectoryNames } from '../context/names';
import { useRunIdentities } from '../execution/runIdentity';
import { useNow } from '../home/hooks';
import { useInbox } from './hooks';

export function TasksPage() {
  const inbox = useInbox();
  const { projects } = useOrgContext();
  const names = useDirectoryNames();
  // The page's clock, for "started 1d ago" (render stays pure).
  const now = useNow();
  const tasks = inbox.data?.items ?? [];
  const stepOf = new Map(tasks.map((task) => [task.execution_id, task.step_run_id]));
  const runInfo = useRunIdentities(
    tasks.map((task) => task.execution_id),
    names,
    (executionId) => stepOf.get(executionId),
  );
  return (
    <>
      <PageHeader title="My tasks" />
      <WaitingReviews className="mb-5" />
      <WaitingReviews mine className="mb-5" />
      <RunnerNotices />
      {inbox.isLoading ? (
        <div aria-busy="true" className="grid gap-2">
          <p role="status" className="sr-only">
            Loading your tasks…
          </p>
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : null}
      {inbox.isError ? (
        <ErrorState
          message="Your tasks could not be loaded."
          code={inbox.error instanceof ApiError ? inbox.error.code : undefined}
          requestId={
            inbox.error instanceof ApiError ? (inbox.error.requestId ?? undefined) : undefined
          }
          onRetry={() => void inbox.refetch()}
        />
      ) : null}
      {inbox.data?.truncated ? (
        <p role="status" className="text-xs text-fg-muted">
          Showing your first {inbox.data.items.length} tasks. Finish some to see the rest.
        </p>
      ) : null}
      {inbox.data ? (
        <InboxList
          items={inbox.data.items}
          runInfo={runInfo}
          now={now}
          projectTitles={new Map(projects.map((p) => [p.id, p.title]))}
          renderTaskLink={(task, props) => (
            <Link
              key={task.step_run_id}
              to="/x/$exe"
              params={{ exe: task.execution_id }}
              search={{ step: task.step_run_id }}
              {...props}
            />
          )}
        />
      ) : null}
    </>
  );
}
