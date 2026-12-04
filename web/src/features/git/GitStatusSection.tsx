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
    <section
      id="git-status"
      aria-labelledby="git-status-title"
      className="grid gap-4 rounded-lg border border-border bg-surface p-6 text-sm"
    >
      <h2 id="git-status-title" className="font-semibold text-fg">
        Git status
      </h2>
      {status.isPending ? <p role="status">Loading Git status…</p> : null}
      {status.isError ? (
        <div role="alert" className="flex items-center gap-3">
          Git status could not be loaded.
          <Button size="sm" variant="secondary" onClick={() => void status.refetch()}>
            Retry
          </Button>
        </div>
      ) : null}
      {data ? (
        <>
          <dl className="grid gap-2 break-words">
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
          </dl>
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
          <div>
            <h3 className="font-medium">Open proposals</h3>
            {data.active_proposals.items.length ? (
              <ul className="mt-1 grid gap-2">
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
            <div className="mt-2 flex gap-2">
              {proposalCursor ? (
                <Button size="sm" variant="secondary" onClick={() => setProposalCursor(undefined)}>
                  First proposals
                </Button>
              ) : null}
              {data.active_proposals.next_cursor ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setProposalCursor(data.active_proposals.next_cursor ?? undefined)}
                >
                  More proposals
                </Button>
              ) : null}
            </div>
          </div>
          <div>
            <h3 className="font-medium">Detached runbooks</h3>
            {data.detached_runbooks.items.length ? (
              <ul className="mt-1 grid gap-2">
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
            <div className="mt-2 flex gap-2">
              {detachedCursor ? (
                <Button size="sm" variant="secondary" onClick={() => setDetachedCursor(undefined)}>
                  First detached runbooks
                </Button>
              ) : null}
              {data.detached_runbooks.next_cursor ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setDetachedCursor(data.detached_runbooks.next_cursor ?? undefined)}
                >
                  More detached runbooks
                </Button>
              ) : null}
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
