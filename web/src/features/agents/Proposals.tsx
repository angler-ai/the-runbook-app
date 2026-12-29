import { ConfigReview } from './ConfigReview';
import { useMe } from '../../api/hooks';
import { useMyProjectRole } from '../execution/hooks';
import { projectAllowed } from '../runner/presentation';
import { RunnerLink } from '../runner/roots';
import { selectClasses } from '../runner/runnerForms';
import { DataTable, useTablePreference, type DataTableProps } from '../../ui/lists/DataTable';
import type { ReactNode } from 'react';
import {
  proposalShown,
  useProjectTableScope,
  useProposalGroups,
  useRunnerRoot,
} from '../runner/roots';
import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { TablePreferenceScope } from '../../ui/lists/TablePreferenceScope';
import { GitPullRequest } from 'lucide-react';
import { EmptyState } from '../../ui/layout';
import { useDirectoryNames } from '../context/names';
import { StatusPill } from '../../ui/status/StatusPill';
import { Button } from '../../ui/primitives/button';
import {
  runnerError,
  runnerQueryOptions,
  useRunnerMutation,
  useRunnerQuery,
  type Items,
  type Row,
  type RunnerStatus,
} from '../runner/api';
import { resourceName, sentenceCase } from '../runner/presentation';
import { Diff } from './AgentVersions';

export interface Proposal {
  id: string;
  kind: string;
  status: string;
  diff: Row;
  target_id?: string | null;
  project_id?: string | null;
  proposed_by?: { kind?: string; id?: string } | string;
  reason?: string;
  review_digest?: string;
  retry_attempt?: string;
  sponsor_id?: string;
  expires_at?: string;
}

function proposalChange(item: Proposal): Row {
  const change = item.kind === 'catalog.change' && item.diff.change;
  if (change && typeof change === 'object' && !Array.isArray(change)) return change as Row;
  return Object.fromEntries(Object.entries(item.diff).filter(([key]) => key !== 'project_id'));
}

function proposalResource(item: Proposal) {
  if (item.kind === 'catalog.change') {
    const resource = item.diff.resource;
    if (resource === 'policy') return '/policy';
    if (
      !item.target_id ||
      !['groups', 'providers', 'profiles', 'mcp-servers', 'environments'].includes(String(resource))
    )
      return undefined;
    return `/${String(resource)}/${item.target_id}`;
  }
  if (!item.target_id) return undefined;
  if (item.kind === 'credential.change') return `/credentials/${item.target_id}`;
  if (item.kind === 'agent.change' && typeof item.diff.project_id === 'string')
    return `/projects/${item.diff.project_id}/agents/${item.target_id}`;
  return undefined;
}

// A conversation shows one review without the list filters or table chrome.
function ProposalTable({ single, ...props }: DataTableProps & { single?: boolean }) {
  if (!single) return <DataTable {...props} />;
  const row = props.rows[0];
  if (!row) return null;
  const [title, status, , review] = row.cells;
  return (
    <div className="grid min-w-0 gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {title}
        {status}
      </div>
      {review}
    </div>
  );
}

export function ProposalList({
  single,
  status,
  items,
  canDecide,
  canReviewProjectCredentials = false,
  decide,
  before,
  nameOf,
  filters,
  pendingOnly,
  loading,
}: {
  single?: boolean;
  items: Proposal[];
  status?: RunnerStatus;
  canDecide: boolean;
  canReviewProjectCredentials?: boolean;
  decide: (id: string, action: 'approve' | 'reject', unrestrictedAck?: true) => Promise<void>;
  before?: (item: Proposal) => Row | undefined;
  /** A person's display name for a user ID. */
  nameOf?: (id: string) => string;
  filters?: ReactNode;
  pendingOnly?: boolean;
  loading?: boolean;
}) {
  const [acks, setAcks] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState<string>();
  const [feedback, setFeedback] = useState<{ error: boolean; text: string }>();
  const who = (id?: string) => {
    if (!id) return undefined;
    if (!id.startsWith('usr_')) return 'An agent';
    const name = nameOf?.(id);
    return name && name !== id ? name : 'Former member';
  };
  const [proposalStatus, setProposalStatus] = useTablePreference<string>(
    'proposals.status',
    pendingOnly ? 'open' : '',
  );
  return (
    <div className="grid min-w-0 gap-3">
      <ProposalTable
        single={single}
        label="Proposals"
        columns={['Proposal', 'Status', 'Proposed by', 'Review']}
        loading={loading}
        filters={
          <>
            <label className="flex items-center gap-2 text-sm">
              Status
              <select
                className={selectClasses}
                value={proposalStatus}
                onChange={(event) => setProposalStatus(event.target.value)}
              >
                <option value="">All statuses</option>
                {['open', 'approved', 'rejected', 'expired', 'withdrawn', 'stale'].map((value) => (
                  <option key={value} value={value}>
                    {sentenceCase(value)}
                  </option>
                ))}
              </select>
            </label>
            {filters}
          </>
        }
        emptyState={
          <EmptyState
            icon={GitPullRequest}
            title="No proposals"
            description="Agent-proposed configuration changes will appear here for review."
          />
        }
        rows={items
          .filter((item) => single || !proposalStatus || item.status === proposalStatus)
          .map((item) => {
            const projectCredential = item.kind === 'credential.change' && Boolean(item.project_id);
            const unrestricted = projectCredential && item.diff.operation !== 'revoke';
            const canReview = projectCredential ? canReviewProjectCredentials : canDecide;
            const title =
              item.kind === 'config.v1'
                ? sentenceCase(String(item.diff.operation)) +
                  ' ' +
                  String(item.diff.resource).replaceAll('-', ' ')
                : item.kind === 'group.projects'
                  ? 'Change group project access'
                  : item.kind === 'agent.change'
                    ? item.diff.method === 'DELETE'
                      ? 'Archive agent'
                      : item.diff.method === 'POST'
                        ? 'Pause agent'
                        : item.target_id
                          ? 'Change agent'
                          : 'Create agent'
                    : item.kind === 'credential.change'
                      ? item.diff.operation === 'revoke'
                        ? 'Revoke credential'
                        : 'Change credential'
                      : item.diff.method === 'DELETE'
                        ? 'Delete runner catalog entry'
                        : 'Change runner catalog';
            const proposer =
              who(typeof item.proposed_by === 'string' ? item.proposed_by : item.proposed_by?.id) ??
              'unknown';
            return {
              id: item.id,
              values: [title, item.status, proposer],
              cells: [
                <span className="font-medium">{title}</span>,
                <StatusPill
                  status={
                    item.status === 'open'
                      ? 'waiting'
                      : item.status === 'approved'
                        ? 'succeeded'
                        : 'cancelled'
                  }
                  label={item.retry_attempt ? 'Pending confirmation' : sentenceCase(item.status)}
                />,
                proposer,
                item.kind === 'config.v1' ? (
                  status && (
                    <ConfigReview
                      inline={single}
                      status={status}
                      item={item}
                      proposer={proposer}
                      sponsor={who(item.sponsor_id)}
                    />
                  )
                ) : (
                  <details open={single} className="min-w-40">
                    <summary className="cursor-pointer text-accent">
                      Review {title.toLowerCase()}
                    </summary>
                    <div className="mt-2 grid gap-2">
                      {(item.kind === 'group.projects' ||
                        item.diff.method === 'DELETE' ||
                        item.diff.method === 'POST' ||
                        item.diff.operation === 'revoke') &&
                        item.target_id && (
                          <p className="mt-1 text-xs text-fg-muted">{item.target_id}</p>
                        )}
                      {item.kind === 'catalog.change' && typeof item.diff.resource === 'string' && (
                        <p className="mt-1 text-xs text-fg-muted">
                          {resourceName(item.diff.resource)}
                        </p>
                      )}
                      <p className="my-2 text-sm text-fg-muted">
                        Proposed by {proposer}
                        {item.sponsor_id && ` · Sponsored by ${who(item.sponsor_id)}`}
                        {item.expires_at &&
                          ` · Expires ${new Date(item.expires_at).toLocaleString()}`}
                      </p>
                      {item.reason && <p className="mb-2 text-sm">{item.reason}</p>}
                      <Diff before={before?.(item)} after={proposalChange(item)} />
                      {unrestricted && (
                        <p className="mt-2 text-sm text-warn">
                          This exposes the real secret value to the agent. It can send the value
                          anywhere the sandbox can reach.
                        </p>
                      )}
                      {unrestricted && canReview && item.status === 'open' && (
                        <label className="mt-2 flex items-center gap-2 text-sm">
                          <input
                            type="checkbox"
                            checked={Boolean(acks[item.id])}
                            onChange={(event) =>
                              setAcks({ ...acks, [item.id]: event.target.checked })
                            }
                          />
                          I acknowledge unrestricted networking for this credential.
                        </label>
                      )}
                      {item.retry_attempt && (
                        <p role="status">
                          The outcome is unconfirmed. Check the current state before retrying. A
                          retry can contact the provider again. You can close without retrying. This
                          does not undo a change that the provider may already have made.
                        </p>
                      )}
                      {canReview && item.status === 'open' && (
                        <div className="mt-3 flex gap-2">
                          {(['approve', 'reject'] as const).map((action) => (
                            <Button
                              key={action}
                              variant={action === 'approve' ? 'primary' : 'secondary'}
                              disabled={
                                Boolean(pending) ||
                                (action === 'approve' && unrestricted && !acks[item.id])
                              }
                              onClick={async () => {
                                setPending(item.id);
                                setFeedback(undefined);
                                try {
                                  if (action === 'approve' && unrestricted)
                                    await decide(item.id, action, true);
                                  else await decide(item.id, action);
                                  setFeedback({
                                    error: false,
                                    text:
                                      action === 'approve'
                                        ? 'Proposal approved.'
                                        : item.retry_attempt
                                          ? 'Closed without confirming the outcome.'
                                          : 'Proposal rejected.',
                                  });
                                } catch (error) {
                                  setFeedback({ error: true, text: runnerError(error) });
                                } finally {
                                  setPending(undefined);
                                }
                              }}
                            >
                              {item.retry_attempt
                                ? action === 'approve'
                                  ? 'Retry'
                                  : 'Close without retrying'
                                : action === 'approve'
                                  ? 'Approve'
                                  : 'Reject'}
                            </Button>
                          ))}
                        </div>
                      )}
                    </div>
                  </details>
                ),
              ],
            };
          })}
      />
      {feedback && (
        <p
          role={feedback.error ? 'alert' : 'status'}
          className={feedback.error ? 'text-danger' : ''}
        >
          {feedback.text}
        </p>
      )}
    </div>
  );
}

export function PendingProposals({ status, project }: { status: RunnerStatus; project?: string }) {
  const query = useRunnerQuery<Items<Proposal>>(status, '/proposals');
  const { root, roots } = useRunnerRoot();
  const groupOf = useProposalGroups(status, query.data?.items);
  const count = query.data?.items.filter(
    (item) =>
      item.status === 'open' &&
      (!project || (item.project_id ?? item.diff.project_id) === project) &&
      proposalShown(groupOf(item), root, roots),
  ).length;
  if (query.error)
    return (
      <p role="alert" className="text-danger">
        {runnerError(query.error)}
      </p>
    );
  return count ? (
    <RunnerLink
      to="/runner/proposals"
      search={{ tab: project ? 'project' : 'all' }}
      className="w-fit text-sm font-medium text-accent hover:underline"
    >
      {count} {count === 1 ? 'proposal' : 'proposals'} waiting for review
    </RunnerLink>
  ) : null;
}
export function Proposals({
  proposalId,
  status,
  canDecide,
  canReviewProjectCredentials = false,
  allProjects,
  pendingOnly,
}: {
  status: RunnerStatus;
  canDecide: boolean;
  canReviewProjectCredentials?: boolean;
  proposalId?: string;
  allProjects?: boolean;
  pendingOnly?: boolean;
}) {
  const query = useRunnerQuery<Items<Proposal>>(status, '/proposals');
  const { nameOf } = useDirectoryNames(true);
  const mutation = useRunnerMutation(status);
  const { root, roots, admin } = useRunnerRoot();
  const scope = useProjectTableScope(allProjects);
  const selected = proposalId
    ? query.data?.items.find((item) => item.id === proposalId)
    : undefined;
  const projectId = proposalId
    ? (selected?.project_id ??
      (typeof selected?.diff.project_id === 'string' ? selected.diff.project_id : undefined))
    : scope.project?.id;
  // Project admins could review their project's proposals on the former embedded list.
  const me = useMe();
  const role = useMyProjectRole(!canDecide ? projectId : undefined, me.data?.user?.id);
  const projectAdmin =
    role === 'admin' &&
    projectAllowed(status, projectId) &&
    !scope.project?.archived &&
    me.data?.credential.actor_kind === 'human' &&
    me.data.credential.scopes?.includes('runner:admin');
  const groupOf = useProposalGroups(status, query.data?.items);
  const proposals = (query.data?.items ?? []).filter((item) =>
    proposalShown(groupOf(item), root, roots),
  );
  const inScope = (item: Proposal) =>
    !projectId || (item.project_id ?? item.diff.project_id) === projectId;
  const items = proposalId ? (selected ? [selected] : []) : proposals.filter(inScope);
  const hidden = admin
    ? proposals.filter((item) => !inScope(item) && item.status === 'open').length
    : 0;
  const paths = [
    ...new Set(
      items.flatMap((item) => {
        const path = item.status === 'open' ? proposalResource(item) : undefined;
        return path ? [path] : [];
      }),
    ),
  ];
  const baseline = useQueries({
    queries: paths.map((path) => runnerQueryOptions<Row>(status, path)),
  });
  if (query.error) return <p role="alert">{runnerError(query.error)}</p>;
  if (proposalId) {
    if (query.isPending) return <p role="status">Loading proposal…</p>;
    if (!selected)
      return <p>This proposal is unavailable. Ask a runner administrator to check it.</p>;
    if (baseline.some((item) => item.isPending))
      return <p role="status">Loading current settings…</p>;
    if (baseline.some((item) => item.isError))
      return <p>Current settings are unavailable. Review the change on the full page.</p>;
  }
  return (
    <div className="grid min-w-0 gap-3">
      {selected?.status === 'open' &&
        selected.kind !== 'config.v1' &&
        !canDecide &&
        !projectAdmin &&
        !(
          selected.kind === 'credential.change' &&
          selected.project_id &&
          canReviewProjectCredentials
        ) && <p>A runner administrator with access to this resource can decide.</p>}
      {!proposalId && hidden > 0 && (
        <button
          type="button"
          onClick={scope.showAll}
          className="w-fit text-sm font-medium text-accent hover:underline"
        >
          {hidden} open {hidden === 1 ? 'proposal' : 'proposals'} in other projects
        </button>
      )}
      {/* A saved search or status must not hide work counted by the runner links. */}
      <TablePreferenceScope.Provider value={undefined}>
        <ProposalList
          single={!!proposalId}
          status={status}
          items={items}
          filters={scope.filter}
          pendingOnly={pendingOnly}
          loading={query.isPending}
          nameOf={nameOf}
          before={(item) => {
            if (item.kind === 'group.projects') {
              const group = status.groups.find(({ id }) => id === item.target_id);
              if (!group) return undefined;
              return group.all_projects ? { all: true } : { project_ids: group.projects };
            }
            const current = baseline[paths.indexOf(proposalResource(item) ?? '')]?.data;
            if (!current) return undefined;
            const previous =
              item.kind === 'agent.change' && current.config && typeof current.config === 'object'
                ? { ...current.config, ...current }
                : current;
            return Object.fromEntries(
              Object.keys(proposalChange(item)).map((key) => [key, previous[key]]),
            );
          }}
          canDecide={Boolean(canDecide || projectAdmin) && status.status === 'online'}
          canReviewProjectCredentials={canReviewProjectCredentials && status.status === 'online'}
          decide={async (id, action, unrestrictedAck) => {
            const item = items.find((p) => p.id === id);
            try {
              await mutation.mutateAsync({
                path: `/proposals/${id}/${action}`,
                method: 'POST',
                ...(unrestrictedAck && { body: { unrestricted_ack: true } }),
                ...(item?.review_digest && {
                  body: {
                    review_digest: item.review_digest,
                    retry_attempt: item.retry_attempt ?? undefined,
                    ...(unrestrictedAck && { unrestricted_ack: true }),
                  },
                }),
              });
            } finally {
              await query.refetch();
            }
          }}
        />
      </TablePreferenceScope.Provider>
    </div>
  );
}
