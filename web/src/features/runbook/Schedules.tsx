import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { PageHeader } from '../../ui/layout';
import { StatusPill } from '../../ui/status/StatusPill';
import { useState } from 'react';
import { api, type Schemas } from '../../api/client';
import { ConfirmDialog } from '../../ui/actions/ConfirmDialog';
import { Button } from '../../ui/primitives/button';
import { Rows } from '../runner/presentation';

const path = '/v1/projects/{p}/schedules';
type Status = Schemas['TriggerStatus'];
const date = (ms: number) =>
  new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });

function Result({
  attempt,
  status,
}: {
  attempt: Schemas['TriggerAttempt'];
  status?: Status['last_run_status'];
}) {
  return (
    <div className="grid gap-1 wrap-anywhere">
      {attempt.execution_id ? (
        <Link className="text-accent underline" to="/x/$exe" params={{ exe: attempt.execution_id }}>
          {status ? <StatusPill status={status} /> : 'Run started'}
        </Link>
      ) : (
        <span className="text-danger">
          {attempt.explanation ?? `The trigger could not start a run. (${attempt.code})`}
        </span>
      )}
      {!!attempt.retry_count && (
        <span>
          {attempt.execution_id ? 'Started late after ' : ''}
          {attempt.retry_count} {attempt.retry_count === 1 ? 'retry' : 'retries'}
        </span>
      )}
      <span className="text-xs text-fg-muted">{date(attempt.at_ms)}</span>
    </div>
  );
}

// Core already resolves known human actors to their display names.
function scheduleActor(actor?: string | null) {
  if (!actor || /^(human:|user:|usr_)/.test(actor)) return 'a former member';
  if (actor.startsWith('agent:')) return 'an agent';
  if (actor.startsWith('service:')) return 'a service';
  return actor;
}

export function Schedules({ projectRef, slug }: { projectRef: string; slug?: string }) {
  const client = useQueryClient();
  const params = { path: { p: projectRef } };
  const prefix = ['projects', projectRef, 'schedules'];
  const queryKey = [...prefix, slug ?? null];
  const [selected, select] = useState<Status | null>(null);
  const query = useQuery({
    queryKey,
    refetchInterval: 60000,
    queryFn: async () => {
      const { data, error } = await api.GET(path, {
        params: { ...params, query: { runbook: slug } },
      });
      if (!data) throw error;
      return data;
    },
  });
  const change = useMutation({
    mutationFn: async (row: Status) => {
      const { data, error } = await api.PUT(path, {
        params,
        body: { runbook_id: row.runbook_id, trigger_id: row.trigger_id, paused: !row.paused },
      });
      if (!data) throw error;
      return data;
    },
    onSuccess: (data) => {
      const updated = data.items[0];
      client.setQueriesData<Schemas['TriggerStatusList']>({ queryKey: prefix }, (old) =>
        old && updated
          ? {
              ...old,
              can_edit: data.can_edit,
              items: old.items.map((row) =>
                (row.schedule || row.slack) &&
                row.runbook_id === updated.runbook_id &&
                row.trigger_id === updated.trigger_id
                  ? updated
                  : row,
              ),
            }
          : old,
      );
      select(null);
    },
  });
  if (query.isError)
    return (
      <p role="alert">
        Could not load trigger history.{' '}
        <Button variant="secondary" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </p>
    );
  if (!query.data) return <p role="status">Loading schedules…</p>;
  const items = query.data.items.filter((s) => (slug ? s.slug === slug : s.schedule));
  if (!items.length) return <p className="text-sm text-fg-muted">No published schedules.</p>;
  const action = selected?.paused ? 'Resume' : 'Pause';
  return (
    <>
      <Rows
        title={slug ? 'Trigger activity' : undefined}
        label="Trigger activity"
        columns={['Trigger', 'Next run', 'Last result', 'History', 'State and controls']}
        rows={items.map((row) => ({
          id: `${row.runbook_id}:${row.schedule}:${row.trigger_id}`,
          cells: [
            <div className="grid gap-1 wrap-anywhere">
              {!slug && (
                <Link
                  className="text-accent underline"
                  to="/p/$project/runbooks/$rb"
                  params={{ project: projectRef, rb: row.runbook_id }}
                  hash="triggers"
                >
                  {row.runbook_title}
                </Link>
              )}
              <strong>{row.trigger_id}</strong>
              <span className="text-xs text-fg-muted">
                {row.schedule ? `${row.cron} · ${row.timezone}` : row.slack ? 'Slack' : 'Webhook'}
              </span>
            </div>,
            row.paused ? (
              'Paused'
            ) : row.next_at_ms ? (
              <span className="wrap-anywhere">
                {date(row.next_at_ms)} · Schedule zone {row.timezone}
              </span>
            ) : row.schedule ? (
              'No upcoming run'
            ) : (
              'On request'
            ),
            row.history[0] ? (
              <Result attempt={row.history[0]} status={row.last_run_status} />
            ) : (
              'No attempts'
            ),
            row.history.length ? (
              <details>
                <summary className="cursor-pointer text-accent">Last {row.history.length}</summary>
                <ol className="grid gap-3 py-2">
                  {row.history.map((attempt, index) => (
                    <li key={index}>
                      <Result attempt={attempt} />
                    </li>
                  ))}
                </ol>
              </details>
            ) : (
              '—'
            ),
            row.schedule || row.slack ? (
              <div className="grid gap-1 wrap-anywhere">
                {row.paused ? 'Paused' : 'Active'}
                {query.data.can_edit && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      change.reset();
                      select(row);
                    }}
                  >
                    {row.paused ? 'Resume' : 'Pause'}
                  </Button>
                )}
                {row.changed_at_ms && (
                  <span className="text-xs text-fg-muted">
                    {row.paused ? 'Paused' : 'Resumed'} by {scheduleActor(row.changed_by)} ·{' '}
                    {date(row.changed_at_ms)}
                  </span>
                )}
              </div>
            ) : (
              '—'
            ),
          ],
        }))}
      />
      {selected && (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open && !change.isPending) select(null);
          }}
          title={`${action} ${selected.trigger_id}?`}
          description={`${selected.runbook_title} · Missed runs will not start on resume. This setting carries over when you publish.`}
          confirmLabel={action}
          pending={change.isPending}
          error={change.isError ? 'Could not change the trigger. Try again.' : undefined}
          onConfirm={() => change.mutate(selected)}
        />
      )}
    </>
  );
}

export function ProjectSchedules() {
  const { project } = useParams({ from: '/_authenticated/p/$project/schedules' });
  return (
    <>
      <PageHeader title="Schedules" />
      <Schedules projectRef={project} />
    </>
  );
}
