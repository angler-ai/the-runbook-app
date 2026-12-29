import { FramedCard } from '../../ui/layout/FramedCard';
import { useDirectoryNames } from '../context/names';
import {
  GitFunctionDependencies,
  type GitDependencies,
} from '../functions/GitFunctionDependencies';
import { useFunctionsAvailable } from '../functions/api';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { api, ApiError, newActionId, type Schemas } from '../../api/client';
import { queryKeys } from '../../api/query-keys';
import { PageHeader } from '../../ui/layout';
import { Button } from '../../ui/primitives/button';
import { fieldClasses } from '../../ui/primitives/input';
import { useGitStatus } from './hooks';

type Decision = Schemas['GitReviewDecisionRequest'];

export function GitReviewPage() {
  const { project, batch } = useParams({ from: '/_authenticated/p/$project/git/reviews/$batch' });
  return <Review key={project + '/' + batch} project={project} batch={batch} />;
}

export function Review({
  project,
  batch,
  inline = false,
}: {
  project: string;
  batch: string;
  inline?: boolean;
}) {
  const { nameOf } = useDirectoryNames(true);
  const client = useQueryClient();
  const functionsAvailable = useFunctionsAvailable();
  const path = { p: project, batch };
  const queryKey = queryKeys.gitReview(project, batch);
  const review = useQuery({
    queryKey,
    refetchOnMount: inline ? 'always' : true,
    queryFn: async () => {
      const { data, response } = await api.GET('/v1/projects/{p}/git/reviews/{batch}', {
        params: { path },
        cache: 'no-store',
      });
      return {
        view: data! as Schemas['GitReviewView'] & { dependencies?: GitDependencies },
        etag: response.headers.get('etag'),
      };
    },
  });
  const [reason, setReason] = useState('');
  const attempted = useRef<{ etag: string; body: Decision; key: string } | null>(null);
  const decide = useMutation({
    mutationFn: async ({ etag, body }: { etag: string; body: Decision }) => {
      const last = attempted.current;
      const key =
        last?.etag === etag &&
        last.body.decision === body.decision &&
        last.body.reason === body.reason
          ? last.key
          : newActionId();
      attempted.current = { etag, body, key };
      await api.POST('/v1/projects/{p}/git/reviews/{batch}/decision', {
        params: { path, header: { 'If-Match': etag, 'Idempotency-Key': key } },
        body,
      });
    },
    onSuccess: async () => {
      attempted.current = null;
      setReason('');
      await Promise.all([
        review.refetch(),
        client.invalidateQueries({ queryKey: queryKeys.gitStatus(project) }),
        client.invalidateQueries({ queryKey: queryKeys.runbooks(project) }),
        client.invalidateQueries({ queryKey: ['runbooks'] }),
      ]);
    },
    onError: async (error) => {
      if (error instanceof ApiError && [403, 409, 412].includes(error.status)) {
        attempted.current = null;
        await review.refetch();
      }
    },
  });
  const conflict = decide.error instanceof ApiError && [409, 412].includes(decide.error.status);
  const data = review.data;
  const summary = data?.view.review;
  const status = useGitStatus(project, {}, conflict || summary?.state === 'superseded');
  const current = status.data?.pending_review?.position.batch_id;
  const mayDecide =
    data?.view.can_decide &&
    summary?.state === 'pending' &&
    !(decide.error instanceof ApiError && decide.error.status === 403);
  const incomplete =
    inline &&
    data &&
    (data.view.bodies_expired ||
      !data.etag ||
      data.view.items.length !== summary?.item_count ||
      review.isError);
  const disabled = !data?.etag || review.isFetching || review.isError || decide.isPending;
  const blockers = data?.view.blockers ?? [];
  const resubmit =
    summary?.supersede_cause === 'catalog_changed' || summary?.supersede_cause === 'policy_changed';

  function submit(decision: Decision['decision']) {
    if (!mayDecide || disabled || !data?.etag || (decision === 'approve' && blockers.length))
      return;
    decide.mutate({
      etag: data.etag,
      body: { decision, reason: decision === 'reject' ? reason.trim() : null },
    });
  }

  return (
    <>
      {!inline && <PageHeader title="Review Git push" />}
      <div className="grid gap-5 text-sm">
        {!inline && (
          <Link
            className="w-fit underline"
            to="/p/$project/settings"
            params={{ project }}
            hash="git-status"
          >
            Git status
          </Link>
        )}
        {review.isPending ? <p role="status">Loading review…</p> : null}
        {review.isError ? (
          <p role="alert">
            This review could not be loaded.{' '}
            <Button variant="secondary" size="sm" onClick={() => void review.refetch()}>
              Retry
            </Button>
          </p>
        ) : null}
        {data && summary ? (
          <>
            <FramedCard title="Git push">
              <dl className="grid gap-3 p-4 wrap-anywhere sm:grid-cols-2">
                <div>
                  <dt className="font-medium">State</dt>
                  <dd className="capitalize">{summary.state}</dd>
                </div>
                <div>
                  <dt className="font-medium">Items</dt>
                  <dd>{summary.item_count}</dd>
                </div>
                <div>
                  <dt className="font-medium">Branch</dt>
                  <dd>{summary.position.branch ?? 'Unknown'}</dd>
                </div>
                <div>
                  <dt className="font-medium">Commit</dt>
                  <dd className="font-mono">{summary.position.commit_sha ?? 'Unknown'}</dd>
                </div>
                <div>
                  <dt className="font-medium">Submitted by</dt>
                  <dd>
                    {summary.submitted_by.kind} ·{' '}
                    <span title={summary.submitted_by.id}>{nameOf(summary.submitted_by.id)}</span>
                  </dd>
                </div>
                <div>
                  <dt className="font-medium">Received</dt>
                  <dd>{new Date(summary.position.accepted_at_ms).toLocaleString()}</dd>
                </div>
                {summary.disposition_reason ? (
                  <div className="sm:col-span-2">
                    <dt className="font-medium">Reason</dt>
                    <dd>{summary.disposition_reason}</dd>
                  </div>
                ) : null}
              </dl>
            </FramedCard>
            {decide.isError ? (
              <p role="alert" className="text-verdict-fail-fg">
                {conflict
                  ? 'The review changed. Check the refreshed state before deciding again.'
                  : 'The decision could not be completed. Check the review state before trying again.'}
              </p>
            ) : null}
            {current && current !== batch ? (
              <Link
                className="w-fit underline"
                to="/p/$project/git/reviews/$batch"
                params={{ project, batch: current }}
              >
                Open the current review
              </Link>
            ) : null}
            {resubmit ? (
              <p>
                After resolving the conflict, submit the same folder and commit again with{' '}
                <code>--retry-batch {batch}</code>.
              </p>
            ) : null}
            {blockers.length > 0 && (
              <section aria-label="Publication blocked" className="grid gap-2">
                <h2 className="font-semibold">Publication blocked</h2>
                <ul className="list-disc pl-5">
                  {blockers.map((blocker, index) => (
                    <li key={index}>
                      {blocker.file && (
                        <code className="mr-2">
                          {blocker.file}
                          {blocker.path}
                        </code>
                      )}
                      {blocker.message}
                    </li>
                  ))}
                </ul>
                <p>
                  After resolving the blockers, submit the same folder and commit with{' '}
                  <code>--retry-batch {batch}</code> to review the new pins.
                </p>
              </section>
            )}
            <FramedCard title="Changes in this push" bodyClassName="grid gap-3 p-4">
              {data.view.bodies_expired ? <p>The review diff has expired.</p> : null}
              {data.view.items.map((item) => (
                <ReviewItem
                  key={item.item_id + data.etag}
                  project={project}
                  batch={batch}
                  item={item}
                  expired={data.view.bodies_expired}
                />
              ))}
            </FramedCard>
            {functionsAvailable && data.view.dependencies && !data.view.bodies_expired && (
              <GitFunctionDependencies project={project} dependencies={data.view.dependencies} />
            )}
            {inline && summary.state === 'pending' && !mayDecide && (
              <p>
                A project editor or administrator with publishing access can decide this review.
              </p>
            )}
            {incomplete && (
              <p>
                This card cannot show the complete review. Open the full page to check the batch.
              </p>
            )}
            {mayDecide && !incomplete ? (
              <FramedCard title="Decide this batch" bodyClassName="grid gap-3 p-4">
                <p>
                  Approval publishes all changes in the batch. Rejection keeps the current published
                  versions.
                </p>
                <label className="grid gap-1">
                  Reason for rejection
                  <textarea
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    maxLength={500}
                    rows={3}
                    className={fieldClasses + ' py-2'}
                  />
                </label>
                <div className="flex flex-wrap gap-2">
                  <Button
                    disabled={disabled || blockers.length > 0}
                    onClick={() => submit('approve')}
                  >
                    Approve and publish
                  </Button>
                  <Button
                    disabled={disabled || !reason.trim()}
                    variant="secondary"
                    onClick={() => submit('reject')}
                  >
                    Reject batch
                  </Button>
                </div>
              </FramedCard>
            ) : null}
          </>
        ) : null}
      </div>
    </>
  );
}

function ReviewItem({
  project,
  batch,
  item,
  expired,
}: {
  project: string;
  batch: string;
  item: Schemas['GitReviewItemSummary'];
  expired: boolean;
}) {
  const [open, setOpen] = useState(false);
  const diff = useQuery({
    queryKey: [...queryKeys.gitReview(project, batch), 'item', item.slug],
    enabled: open && !expired,
    queryFn: async ({ signal }) => {
      const { data } = await api.GET('/v1/projects/{p}/git/reviews/{batch}/items/{slug}', {
        params: { path: { p: project, batch, slug: item.slug } },
        signal,
      });
      return data!;
    },
  });
  return (
    <details
      className="min-w-0 rounded-md border border-border p-3"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer break-words">
        <span className="capitalize">{item.action}</span> · {item.path ?? item.slug}
      </summary>
      {item.warnings.length ? (
        <ul className="my-2 list-disc pl-5">
          {item.warnings.map((warning, index) => (
            <li key={index}>{warning.message}</li>
          ))}
        </ul>
      ) : null}
      {open && !expired ? (
        <div className="mt-3">
          {diff.isPending ? <p role="status">Loading diff…</p> : null}
          {diff.isError ? (
            <p role="alert">
              The diff could not be loaded.{' '}
              <Button size="sm" variant="secondary" onClick={() => void diff.refetch()}>
                Retry
              </Button>
            </p>
          ) : null}
          {diff.data ? (
            <pre className="max-h-96 overflow-auto rounded-md bg-surface p-3 text-xs">
              <code>{diff.data.unified_diff || 'No source changes.'}</code>
            </pre>
          ) : null}
        </div>
      ) : null}
    </details>
  );
}
