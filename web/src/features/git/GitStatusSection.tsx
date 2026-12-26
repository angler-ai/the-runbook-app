import { FramedCard } from '../../ui/layout/FramedCard';
import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { Schemas } from '../../api/client';
import { Button } from '../../ui/primitives/button';
import { useGitStatus } from './hooks';

export function ProposalDelivery({ proposal }: { proposal: Schemas['GitProposalView'] }) {
  const pr = proposal.receipt?.pull_request;
  let href: string | undefined;
  if (pr) {
    try {
      const url = new URL(pr.url);
      if (url.protocol === 'https:' && !url.username && !url.password) href = url.href;
    } catch {
      // Ignore an invalid external URL.
    }
  }
  return (
    <span className="break-words">
      {href && pr ? (
        <a className="underline" href={href} target="_blank" rel="noopener noreferrer">
          Pull request #{pr.id}
        </a>
      ) : null}
      {href && proposal.delivery_due ? ' · ' : null}
      {proposal.delivery_due ? <span>Revision {proposal.revision} awaiting CI</span> : null}
      {proposal.delivery_error ? <span className="block">{proposal.delivery_error}</span> : null}
    </span>
  );
}

export function GitStatusSection({ project }: { project: string }) {
  const [proposalCursor, setProposalCursor] = useState<string>();
  const [detachedCursor, setDetachedCursor] = useState<string>();
  const status = useGitStatus(project, {
    proposal_cursor: proposalCursor,
    detached_cursor: detachedCursor,
  });
  const data = status.data;
  const last = data?.last_accepted;
  const pending = data?.pending_review;
  return (
    <FramedCard
      title="Git status"
      id="git-status"
      bodyClassName="grid gap-4 p-4 text-sm wrap-anywhere"
    >
      {status.isPending ? <p role="status">Loading Git status…</p> : null}
      {status.isError ? (
        <div role="alert" className="flex items-center gap-3">
          Git status could not be loaded.
          <Button variant="secondary" onClick={() => void status.refetch()}>
            Retry
          </Button>
        </div>
      ) : null}
      {data ? (
        <dl className="grid grid-cols-[minmax(6rem,25%)_minmax(0,1fr)] gap-x-4 gap-y-3 wrap-anywhere [&>div]:contents [&_dt]:text-fg-muted">
          <div>
            <dt className="font-medium">Repository</dt>
            <dd>
              {data.target
                ? `${data.target.repository_key} · ${data.target.branch} · ${data.target.folder || 'Repository root'}`
                : 'Waiting for a push with repository details.'}
            </dd>
          </div>
          <div>
            <dt className="font-medium">Last push</dt>
            <dd>
              {last
                ? `${last.branch ?? 'Unknown branch'} · ${last.commit_sha ?? 'Unknown commit'} · ${new Date(last.accepted_at_ms).toLocaleString()}`
                : 'No pushes yet.'}
            </dd>
          </div>
          {data.last_published ? (
            <div>
              <dt className="font-medium">Last published from Git</dt>
              <dd>
                {data.last_published.branch ?? 'Unknown branch'} ·{' '}
                {data.last_published.commit_sha ?? 'Unknown commit'}
              </dd>
            </div>
          ) : null}
          <div>
            <dt className="font-medium">Pending push</dt>
            <dd>
              {pending ? (
                <p>
                  <Link
                    className="underline"
                    to="/p/$project/git/reviews/$batch"
                    params={{ project, batch: pending.position.batch_id }}
                  >
                    Review pending push
                  </Link>{' '}
                  ({pending.item_count} {pending.item_count === 1 ? 'item' : 'items'})
                </p>
              ) : (
                <p>No push is awaiting review.</p>
              )}
            </dd>
          </div>
          <div>
            <dt className="font-medium">Open proposals</dt>
            <dd>
              {data.active_proposals.items.length ? (
                <ul className="grid gap-2">
                  {data.active_proposals.items.map((proposal) => (
                    <li key={proposal.proposal_id} className="grid">
                      <span>
                        {proposal.slug} · {proposal.summary}
                      </span>
                      <ProposalDelivery proposal={proposal} />
                    </li>
                  ))}
                </ul>
              ) : (
                <p>None.</p>
              )}
              <div className="mt-2 flex flex-wrap gap-2 empty:hidden">
                {proposalCursor ? (
                  <Button variant="secondary" onClick={() => setProposalCursor(undefined)}>
                    First proposals
                  </Button>
                ) : null}
                {data.active_proposals.next_cursor ? (
                  <Button
                    variant="secondary"
                    onClick={() =>
                      setProposalCursor(data.active_proposals.next_cursor ?? undefined)
                    }
                  >
                    More proposals
                  </Button>
                ) : null}
              </div>
            </dd>
          </div>
          <div>
            <dt className="font-medium">Detached runbooks</dt>
            <dd>
              {data.detached_runbooks.items.length ? (
                <ul className="grid gap-2">
                  {data.detached_runbooks.items.map((runbook) => (
                    <li key={runbook.runbook_id}>
                      {runbook.slug}
                      {runbook.archived ? ' (archived)' : ''}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>None.</p>
              )}
              <div className="mt-2 flex flex-wrap gap-2 empty:hidden">
                {detachedCursor ? (
                  <Button variant="secondary" onClick={() => setDetachedCursor(undefined)}>
                    First detached runbooks
                  </Button>
                ) : null}
                {data.detached_runbooks.next_cursor ? (
                  <Button
                    variant="secondary"
                    onClick={() =>
                      setDetachedCursor(data.detached_runbooks.next_cursor ?? undefined)
                    }
                  >
                    More detached runbooks
                  </Button>
                ) : null}
              </div>
            </dd>
          </div>
        </dl>
      ) : null}
    </FramedCard>
  );
}
