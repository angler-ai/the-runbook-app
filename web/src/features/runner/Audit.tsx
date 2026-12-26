import { RunnerSlot } from './RunnerHeader';
import { useState } from 'react';
import { DataTable } from '../../ui/lists/DataTable';
import { StatusPill } from '../../ui/status/StatusPill';
import { resourceName } from './presentation';
import { Button } from '../../ui/primitives/button';
import { runnerError, useRunnerQuery, type RunnerStatus } from './api';
import { useDirectoryNames } from '../context/names';
import { useRunnerRoot } from './roots';

interface AuditEntry {
  seq: string;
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
  const [after, setAfter] = useState('0');
  const query = useRunnerQuery<{ chain?: { ok?: boolean }; items: AuditEntry[] }>(
    status,
    `/audit?after=${after}`,
  );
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
      <DataTable
        label="Runner audit"
        filterColumns={['Resource']}
        searchLabel="Filter audit events"
        loading={query.isPending}
        error={query.error ? runnerError(query.error) : undefined}
        onRetry={() => void query.refetch()}
        cursor={{
          hasMore: page.length === 1000,
          loadMore: () => setAfter(page.at(-1)!.seq),
          label: 'Next page',
        }}
        columns={['Time', 'Actor', 'Action', 'Resource']}
        rows={entries.map((entry) => ({
          id: entry.seq,
          values: [Date.parse(entry.at)],
          cells: [
            new Date(entry.at).toLocaleString(),
            actorName(entry.actor),
            eventName(entry.action),
            resourceName(entry.resource_type),
          ],
        }))}
      />
      <div className="flex gap-2">
        {after !== '0' && (
          <Button variant="secondary" onClick={() => setAfter('0')}>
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
