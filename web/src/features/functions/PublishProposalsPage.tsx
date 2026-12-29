import { FramedCard } from '../../ui/layout/FramedCard';
import { StatusPill } from '../../ui/status/StatusPill';
import { sentenceCase } from '../runner/presentation';
import { nativeSelectClasses } from '../../ui/primitives/input';
import { Link, useParams } from '@tanstack/react-router';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ApiError, type Schemas } from '../../api/client';
import { sessionStore } from '../../api/token-store';
import { formatRelativeTime } from '../../lib/format';
import { PageHeader } from '../../ui/layout/PageHeader';
import { DiffView } from '../../ui/lists/DiffView';
import { Button } from '../../ui/primitives';
import { useOrgContext } from '../context/OrgContext';
import { useDirectoryNames } from '../context/names';
import { FunctionReviewDetails, staleReason } from './PublishReview';
import { functionError } from './api';
import { publishApi, publishKeys, reachLabels } from './publishApi';

type Status = Schemas['PublishProposalStatus'];

function ProposalStatus({ state }: { state: Status }) {
  return (
    <StatusPill
      label={sentenceCase(state)}
      status={
        state === 'approved'
          ? 'succeeded'
          : state === 'open'
            ? 'waiting'
            : state === 'rejected'
              ? 'failed'
              : 'skipped'
      }
    />
  );
}

function proposerName(item: Schemas['PublishProposal'], nameOf: (id: string) => string) {
  const principal = item.proposer.User;
  if (
    principal &&
    typeof principal === 'object' &&
    'user_id' in principal &&
    typeof principal.user_id === 'string'
  ) {
    return nameOf(principal.user_id);
  }
  return 'Project service';
}

export function PublishProposalsPage() {
  const { project, proposal } = useParams({ strict: false }) as {
    project: string;
    proposal?: string;
  };
  const { resolveProject } = useOrgContext();
  const current = resolveProject(project);
  return (
    <div className="grid gap-5">
      <PageHeader title="Publication approvals" description={current?.title} />
      {proposal ? (
        <>
          <Link
            className="text-sm underline"
            to="/p/$project/publish-proposals"
            params={{ project }}
          >
            All publication proposals
          </Link>
          <ProposalDetail key={proposal} project={current?.id ?? project} proposal={proposal} />
        </>
      ) : (
        <ProposalList project={current?.id ?? project} />
      )}
    </div>
  );
}

function ProposalList({ project }: { project: string }) {
  const [status, setStatus] = useState<Status | ''>('open');
  const names = useDirectoryNames();
  const query = useInfiniteQuery({
    queryKey: [...publishKeys.proposals(project), 'list', status],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => publishApi.proposals(project, status || undefined, pageParam),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    retry: false,
  });
  const items = query.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <section className="grid gap-3">
      <label className="flex w-full items-center gap-2 text-sm sm:w-72">
        Status
        <select
          className={nativeSelectClasses}
          value={status}
          onChange={(event) => setStatus(event.target.value as Status | '')}
        >
          <option value="">All</option>
          <option value="open">Open</option>
          <option value="approved">Approved</option>
          <option value="rejected">Rejected</option>
          <option value="withdrawn">Withdrawn</option>
          <option value="stale">Stale</option>
          <option value="expired">Expired</option>
        </select>
      </label>
      {query.isPending && <p role="status">Loading publication proposals…</p>}
      {query.isError && <p role="alert">{functionError(query.error)}</p>}
      {query.isSuccess && !items.length && (
        <p className="text-sm text-fg-muted">No publication proposals.</p>
      )}
      {items.length > 0 && (
        <FramedCard title="Proposals" count={query.hasNextPage ? `${items.length}+` : items.length}>
          <ul className="divide-y divide-border">
            {items.map((item) => (
              <li className="grid gap-1 p-4 text-sm" key={item.proposal_id}>
                <Link
                  className="font-medium underline"
                  to="/p/$project/publish-proposals/$proposal"
                  params={{ project, proposal: item.proposal_id }}
                >
                  {item.runbook_slug} · Draft revision {item.draft_revision}
                </Link>
                <p className="text-fg-muted">
                  {proposerName(item, names.nameOf)} · <ProposalStatus state={item.status} /> ·{' '}
                  {reachLabels[item.classification]}
                  {' · '}
                  <time dateTime={new Date(item.created_at).toISOString()}>
                    {formatRelativeTime(item.created_at)}
                  </time>
                </p>
                {item.slack_notification_failed && (
                  <p className="text-fg-muted">Slack notification failed</p>
                )}
              </li>
            ))}
          </ul>
        </FramedCard>
      )}
      {query.hasNextPage && (
        <div>
          <Button
            variant="secondary"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            Load more
          </Button>
        </div>
      )}
    </section>
  );
}

export function ProposalDetail({
  project,
  proposal,
  inlineAllowed,
}: {
  project: string;
  proposal: string;
  inlineAllowed?: boolean;
}) {
  const queryClient = useQueryClient();
  const names = useDirectoryNames();
  const key = publishKeys.detail(project, proposal);
  const query = useQuery({
    queryKey: key,
    queryFn: () => publishApi.proposal(project, proposal),
    refetchOnMount: inlineAllowed == null ? true : 'always',
    retry: false,
  });
  const attempt = useRef<{ action: 'approve' | 'reject'; digest: string; key: string }>(null);
  const decision = useMutation({
    mutationFn: ({ action, digest }: { action: 'approve' | 'reject'; digest: string }) => {
      if (attempt.current?.action !== action || attempt.current.digest !== digest) {
        attempt.current = { action, digest, key: crypto.randomUUID() };
      }
      return publishApi.decide(project, proposal, action, digest, attempt.current.key);
    },
    onSuccess() {
      void queryClient.invalidateQueries({ queryKey: ['runbooks'] });
      void queryClient.invalidateQueries({ queryKey: ['projects', project, 'runbooks'] });
      void queryClient.invalidateQueries({ queryKey: ['waiting-reviews'] });
      return queryClient.invalidateQueries({ queryKey: publishKeys.proposals(project) });
    },
    onError(error) {
      if (
        error instanceof ApiError &&
        ['publish.proposal_stale', 'publish.proposal_closed'].includes(error.code)
      ) {
        void queryClient.invalidateQueries({ queryKey: publishKeys.proposals(project) });
      }
    },
  });
  const item = query.data;
  if (query.isPending) return <p role="status">Loading publication proposal…</p>;
  if (!item)
    return (
      <p role="alert">
        {functionError(query.error)}
        {inlineAllowed != null &&
          ' Ask a project administrator with publishing access to review the proposal.'}
      </p>
    );
  const forbidden = decision.error instanceof ApiError && decision.error.status === 403;
  const complete = item.review.after_source != null && !query.isError;
  const canDecide =
    inlineAllowed == null || (inlineAllowed && complete && !query.isFetching && !forbidden);
  const failed =
    decision.error instanceof ApiError && decision.error.code === 'publish.proposal_stale';
  const staleCode =
    decision.error instanceof ApiError ? decision.error.body.reason_code : undefined;
  return (
    <FramedCard
      title={
        <>
          {item.runbook_slug} · Draft revision {item.draft_revision}
        </>
      }
      bodyClassName="grid gap-5 p-4"
    >
      <header className="grid gap-1">
        <p className="text-sm text-fg-muted">
          <ProposalStatus state={item.status} /> · {proposerName(item, names.nameOf)}
        </p>
        <p className="text-xs text-fg-muted">
          Expires {new Date(item.expires_at).toLocaleString()}
        </p>
        {item.slack_notification_failed && (
          <p className="text-sm text-fg-muted">Slack notification failed</p>
        )}
        {item.approver && (
          <p className="text-xs text-fg-muted">Decided by {names.nameOf(item.approver)}</p>
        )}
      </header>
      {item.review.after_source === null ? (
        <p className="text-sm text-fg-muted">Source and artifacts have expired.</p>
      ) : (
        <section className="grid gap-2">
          <h3 className="text-sm font-semibold">Source changes</h3>
          <DiffView before={item.review.before_source ?? ''} after={item.review.after_source} />
        </section>
      )}
      <section className="grid gap-2" aria-label="Function changes">
        <h3 className="text-sm font-semibold">Function changes</h3>
        <FunctionReviewDetails review={item.review} />
      </section>
      {decision.isError && !failed && <p role="alert">{functionError(decision.error)}</p>}
      {(item.status === 'stale' || failed) && (
        <p role="status">
          This review is stale.
          {failed && ` ${staleReason(staleCode)}`} Prepare a new proposal for the current draft.
        </p>
      )}
      {inlineAllowed != null && item.status === 'open' && (
        <>
          {(!inlineAllowed || forbidden) && (
            <p>
              A project administrator with publishing access must decide. Independent review may be
              required.
            </p>
          )}
          {!complete && (
            <p>
              The complete review is unavailable here. Open the full page to check the proposal.
            </p>
          )}
        </>
      )}
      {canDecide && item.status === 'open' && !failed && sessionStore.isCookieSession() && (
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={decision.isPending}
            onClick={() => decision.mutate({ action: 'approve', digest: item.review_digest })}
          >
            Approve and publish
          </Button>
          <Button
            variant="secondary"
            disabled={decision.isPending}
            onClick={() => decision.mutate({ action: 'reject', digest: item.review_digest })}
          >
            Reject
          </Button>
        </div>
      )}
    </FramedCard>
  );
}
