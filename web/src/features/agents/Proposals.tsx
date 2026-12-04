import { selectClasses } from '../runner/runnerForms';
import { DataTable, useTablePreference } from '../../ui/lists/DataTable';
import type { ReactNode } from 'react';
import {
  proposalShown,
  useProjectTableScope,
  useProposalGroups,
  useRunnerRoot,
} from '../runner/roots';
import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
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

export function ProposalList({
  items,
  canDecide,
  canReviewProjectCredentials = false,
  decide,
  before,
  nameOf,
  filters,
  loading,
}: {
  items: Proposal[];
  canDecide: boolean;
  canReviewProjectCredentials?: boolean;
  decide: (id: string, action: 'approve' | 'reject', unrestrictedAck?: true) => Promise<void>;
  before?: (item: Proposal) => Row | undefined;
  /** A person's display name for a user ID. */
  nameOf?: (id: string) => string;
  filters?: ReactNode;
  loading?: boolean;
}) {
  const [acks, setAcks] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState<string>();
  const [feedback, setFeedback] = useState<{ error: boolean; text: string }>();
  // People show by name; an agent or other proposer by its id.
  const who = (id?: string) => (id?.startsWith('usr_') && nameOf ? nameOf(id) : id);
  const [proposalStatus, setProposalStatus] = useTablePreference<string>('proposals.status', '');
  return (
    <div className="grid min-w-0 gap-3">
      <DataTable
        label="Proposals"
        columns={['Proposal', 'Status', 'Proposed by', 'Review']}
        loading={loading}
        filters={
          <>
            {filters}
            <label className="flex items-center gap-2 text-sm">
              Status
              <select
                className={selectClasses}
                value={proposalStatus}
                onChange={(event) => setProposalStatus(event.target.value)}
              >
                <option value="">All statuses</option>
                {['open', 'approved', 'rejected', 'expired'].map((value) => (
                  <option key={value} value={value}>
                    {sentenceCase(value)}
                  </option>
                ))}
              </select>
            </label>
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
          .filter((item) => !proposalStatus || item.status === proposalStatus)
          .map((item) => {
            const projectCredential = item.kind === 'credential.change' && Boolean(item.project_id);
            const unrestricted = projectCredential && item.diff.operation !== 'revoke';
            const canReview = projectCredential ? canReviewProjectCredentials : canDecide;
            const title =
              item.kind === 'group.projects'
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
                  label={sentenceCase(item.status)}
                />,
                proposer,
                <details className="min-w-40">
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
                                      : 'Proposal rejected.',
                                });
                              } catch (error) {
                                setFeedback({ error: true, text: runnerError(error) });
                              } finally {
                                setPending(undefined);
                              }
                            }}
                          >
                            {action === 'approve' ? 'Approve' : 'Reject'}
                          </Button>
                        ))}
                      </div>
                    )}
                  </div>
                </details>,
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

export function Proposals({
  status,
  canDecide,
  canReviewProjectCredentials = false,
  project,
  before,
}: {
  status: RunnerStatus;
  canDecide: boolean;
  canReviewProjectCredentials?: boolean;
  project?: string;
  before?: (item: Proposal) => Row | undefined;
}) {
  const query = useRunnerQuery<Items<Proposal>>(status, '/proposals');
  const { nameOf } = useDirectoryNames();
  const mutation = useRunnerMutation(status);
  const { root, roots } = useRunnerRoot();
  const scope = useProjectTableScope();
  const projectId = project ?? scope.project?.id;
  const groupOf = useProposalGroups(status, query.data?.items);
  const items = (query.data?.items ?? []).filter(
    (item) =>
      (!projectId || (item.project_id ?? item.diff.project_id) === projectId) &&
      // Several runners: agent proposals for this runner's agents; others apply to all.
      proposalShown(groupOf(item), root, roots),
  );
  const paths = [
    ...new Set(
      !before
        ? items.flatMap((item) => {
            const path = item.status === 'open' ? proposalResource(item) : undefined;
            return path ? [path] : [];
          })
        : [],
    ),
  ];
  const baseline = useQueries({
    queries: paths.map((path) => runnerQueryOptions<Row>(status, path)),
  });
  if (query.error)
    return (
      <p role="alert" className="text-danger">
        {runnerError(query.error)}
      </p>
    );
  return (
    <ProposalList
      items={items}
      filters={project ? undefined : scope.filter}
      loading={query.isPending}
      nameOf={nameOf}
      before={
        before ??
        ((item) => {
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
        })
      }
      canDecide={canDecide && status.status === 'online'}
      canReviewProjectCredentials={canReviewProjectCredentials && status.status === 'online'}
      decide={async (id, action, unrestrictedAck) => {
        await mutation.mutateAsync({
          path: `/proposals/${id}/${action}`,
          method: 'POST',
          ...(unrestrictedAck && { body: { unrestricted_ack: true } }),
        });
      }}
    />
  );
}
