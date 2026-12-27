import { RunnerSlot } from './RunnerHeader';
import { useState } from 'react';
import { DataTable } from '../../ui/lists/DataTable';
import { StatusPill } from '../../ui/status/StatusPill';
import { resourceName } from './presentation';
import { Button } from '../../ui/primitives/button';
import {
  supportsRunner06,
  runnerError,
  runnerRequest,
  useRunnerQuery,
  type RunnerStatus,
} from './api';
import { useDirectoryNames } from '../context/names';
import { useRunnerRoot } from './roots';

interface AuditEntry {
  seq: string;
  detail?: unknown;
  db_role?: string;
  at: string;
  actor: { kind?: string; id?: string };
  action: string;
  resource_type: string;
  resource_id?: string;
  group_id?: string | null;
  runner_id?: string | null;
}
export function Audit({ status }: { status: RunnerStatus }) {
  const { nameOf } = useDirectoryNames();
  // People show by name; other actors (agents, the runner) by kind or id.
  const actorName = (actor: AuditEntry['actor']) =>
    actor?.id?.startsWith('usr_') ? nameOf(actor.id) : (actor?.id ?? actor?.kind ?? '—');
  const [params, setParams] = useState(new URLSearchParams());
  const [check, setCheck] = useState<string>();
  const query = useRunnerQuery<{ chain?: { ok?: boolean }; items: AuditEntry[]; next?: string }>(
    status,
    `/audit?mode=browse&${params}`,
  );
  async function verify() {
    if (!status.install_id) return;
    setCheck('Verifying…');
    try {
      let next: Record<string, string> | undefined = {};
      while (next) {
        const result: { ok?: boolean; broken_at?: string; next?: Record<string, string> } =
          await runnerRequest(status.install_id, '/audit?mode=verify&' + new URLSearchParams(next));
        if (typeof result.ok !== 'boolean' && !result.next) {
          setCheck('Upgrade the runner to 0.6.0 or later to verify the audit chain.');
          return;
        }
        next = result.next;
        if (!next)
          setCheck(
            result.ok
              ? 'Audit chain verified'
              : `Verification failed at ${result.broken_at ?? 'an unknown entry'}`,
          );
      }
    } catch (error) {
      setCheck(runnerError(error));
    }
  }
  const { root, roots, scoped } = useRunnerRoot();
  // Several runners: this runner's events and org-wide ones (no group or runner).
  const otherRunner = (entry: AuditEntry) => {
    if (!scoped || !root) return false;
    if (entry.group_id && entry.group_id !== root.key) return true;
    if (entry.runner_id && !root.runners.some(({ id }) => id === entry.runner_id)) return true;
    return (
      entry.resource_type === 'groups' &&
      entry.resource_id !== root.key &&
      roots.some(({ key }) => key === entry.resource_id)
    );
  };
  const page = query.data?.items ?? [];
  const entries = page.filter((entry) => !otherRunner(entry));
  return (
    <div className="grid gap-3">
      {query.data?.chain?.ok != null && (
        <RunnerSlot slot="status">
          <StatusPill
            status={query.data.chain.ok ? 'succeeded' : 'failed'}
            label={query.data.chain.ok ? 'Audit chain verified' : 'Audit chain failed verification'}
          />
        </RunnerSlot>
      )}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const filters = new URLSearchParams();
          for (const [key, value] of new FormData(event.currentTarget)) {
            if (value)
              filters.set(
                key,
                key === 'from' || key === 'until'
                  ? new Date(String(value)).toISOString()
                  : String(value).trim(),
              );
          }
          setParams(filters);
        }}
      >
        {['actor', 'resource', 'from', 'until'].map((key, i) => (
          <label key={key} className="grid gap-1 text-sm">
            {['Actor ID', 'Resource type or ID', 'From', 'Before'][i]}
            <input
              className="rounded border border-border bg-surface p-2"
              name={key}
              type={i < 2 ? 'text' : 'datetime-local'}
            />
          </label>
        ))}
        <Button type="submit">Apply filters</Button>
        {supportsRunner06(status.version) ? (
          <Button
            type="button"
            variant="secondary"
            disabled={check === 'Verifying…'}
            onClick={() => void verify()}
          >
            Verify chain
          </Button>
        ) : (
          <p>Upgrade the runner to 0.6.0 or later to verify the audit chain.</p>
        )}
        <span role="status">{check}</span>
      </form>
      <DataTable
        label="Runner audit"
        filterColumns={['Resource']}
        searchLabel="Filter audit events"
        loading={query.isPending}
        error={query.error ? runnerError(query.error) : undefined}
        onRetry={() => void query.refetch()}
        cursor={{
          hasMore: !!query.data?.next,
          loadMore: () =>
            setParams(
              new URLSearchParams({ ...Object.fromEntries(params), before: query.data!.next! }),
            ),
          label: 'Next page',
        }}
        columns={['Time', 'Actor', 'Action', 'Resource', 'Details']}
        rows={entries.map((entry) => ({
          id: entry.seq,
          values: [Date.parse(entry.at)],
          cells: [
            new Date(entry.at).toLocaleString(),
            actorName(entry.actor),
            eventName(entry.action),
            resourceName(entry.resource_type),
            <details key="detail">
              <summary>Details</summary>
              <pre className="max-w-xs whitespace-pre-wrap break-all">
                {JSON.stringify(
                  { resource: entry.resource_id, writer: entry.db_role, detail: entry.detail },
                  null,
                  2,
                )}
              </pre>
            </details>,
          ],
        }))}
      />
      <div className="flex gap-2">
        {params.has('before') && (
          <Button
            variant="secondary"
            onClick={() =>
              setParams((previous) => {
                const copy = new URLSearchParams(previous);
                copy.delete('before');
                return copy;
              })
            }
          >
            First page
          </Button>
        )}
      </div>
    </div>
  );
}

export function eventName(action: string) {
  const labels: Record<string, string> = {
    'catalog.discovered': 'Discovered connection tools',
    'catalog.pinned': 'Pinned connection tools',
    'catalog.created': 'Created catalog entry',
    'catalog.updated': 'Updated catalog entry',
    'catalog.deleted': 'Deleted catalog entry',
  };
  const words = action.replaceAll(/[._-]/g, ' ');
  return labels[action] ?? words.charAt(0).toUpperCase() + words.slice(1);
}
