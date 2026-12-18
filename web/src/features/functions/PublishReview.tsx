import { Link } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ApiError, type Schemas } from '../../api/client';
import { Button } from '../../ui/primitives';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/primitives/dialog';
import { functionApi, functionError, type Review } from './api';
import { FunctionCode } from './FunctionCode';
import { reachLabels } from './publishApi';

const reasonLabels: Record<string, string> = {
  'function.added': 'Function added',
  'function.identity_changed': 'Function identity changed',
  'function.identity_missing': 'Prior function identity unavailable',
  'function.execution_changed': 'Execution environment or group changed',
  'function.environment_updated': 'Built-in runtime image updated by a runner release',
  'function.execution_missing': 'An execution pin is missing',
  'function.binding_added': 'Connection added',
  'function.connection_changed': 'Connection identity changed',
  'function.binding_changed': 'Connection policy or effects changed',
  'function.binding_missing': 'Prior connection pin unavailable',
  'function.destructive_reach': 'Destructive function reach',
};

// Reach reasons grouped by what a reviewer is deciding on.
const reasonGroups: [string, string[]][] = [
  [
    'Code and runtime',
    [
      'function.added',
      'function.identity_changed',
      'function.identity_missing',
      'function.execution_changed',
      'function.environment_updated',
      'function.execution_missing',
    ],
  ],
  [
    'Connection privileges',
    [
      'function.binding_added',
      'function.connection_changed',
      'function.binding_missing',
      'function.destructive_reach',
    ],
  ],
  ['Connection policy', ['function.binding_changed']],
];

type Reason = Schemas['PublishReachReason'];

function groupReasons(reasons: Reason[]) {
  const known = new Set(reasonGroups.flatMap(([, codes]) => codes));
  return [
    ...reasonGroups.map(
      ([label, codes]) => [label, reasons.filter((r) => codes.includes(r.code))] as const,
    ),
    ['Other', reasons.filter((r) => !known.has(r.code))] as const,
  ].filter(([, items]) => items.length > 0);
}

type Binding = {
  pin?: { connection_id?: string; privilege?: string; fingerprint?: string };
  rules?: unknown;
};

/** One line per connection: privilege moves first, then identity, then policy. */
export function connectionChange(old: unknown, next: unknown) {
  const before = old as Binding | undefined;
  const after = next as Binding | undefined;
  if (!before) return `Added${after?.pin?.privilege ? ` · ${after.pin.privilege}` : ''}`;
  if (!after) return `Removed${before.pin?.privilege ? ` · was ${before.pin.privilege}` : ''}`;
  if (before.pin?.privilege !== after.pin?.privilege) {
    return `Privilege ${before.pin?.privilege ?? 'unknown'} → ${after.pin?.privilege ?? 'unknown'}`;
  }
  if (before.pin?.connection_id !== after.pin?.connection_id) return 'Different connection';
  if (JSON.stringify(old) !== JSON.stringify(next)) return 'Policy changed';
  return 'Unchanged';
}

const staleReasons: Record<string, string> = {
  'publish.base_changed': 'Another version of this runbook was published after this review.',
  'publish.proposal_superseded': 'Another version of this runbook was published after this review.',
  'function.head_changed': 'A referenced function has a newer library version.',
  'function.environment_changed':
    'The runner group or runtime image a function would run on changed.',
  'function.binding_changed': 'A connection binding or its request policy changed.',
  'publish.reach_changed': 'The function reach of this publication changed.',
  'publish.snapshot_changed':
    'Another compiled input changed, such as a skill, a team or a project variable.',
  'publish.classifier_changed': 'The publication reach rules were updated.',
  'publish.policy_changed': 'The project publication policy changed.',
  'publish.review_changed': 'The reviewed publication changed while it was being approved.',
  'function.policy_changed': 'The project function settings changed.',
  'spec.function_image_retired': 'A pinned function image was retired.',
  'catalog.draft_conflict': 'The draft changed after this review.',
  'auth.invalid_credential': "The proposer's credential was revoked or lost publish access.",
  'auth.mfa_required': 'The proposer must verify again with two-step verification.',
  'function.publish_forbidden': 'The proposer can no longer publish functions.',
  'runbook.git_managed': 'The runbook is now managed by Git sync.',
  'resource.not_found': 'The runbook or its draft no longer exists.',
};

/** Why a previously reviewed proposal can no longer be approved. */
export function staleReason(code: unknown) {
  return (typeof code === 'string' && staleReasons[code]) || 'The reviewed facts changed.';
}

export function FunctionReviewDetails({ review }: { review: Review }) {
  return (
    <div className="grid gap-5">
      {review.classification && (
        <section className="grid gap-2 text-sm" aria-label="Function reach">
          <h3 className="font-semibold">Function reach · {reachLabels[review.classification]}</h3>
          {groupReasons(review.reasons ?? []).map(([label, items]) => (
            <div key={label} className="grid gap-1">
              <h4 className="font-medium">{label}</h4>
              <ul className="list-disc pl-5">
                {items.map((reason, index) => (
                  <li key={index}>
                    {reasonLabels[reason.code] ?? reason.code} · {reason.path}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </section>
      )}
      {[
        ['Validation problems', review.diagnostics],
        ['Publication blocked', review.blockers],
        ['Warnings', review.warnings],
      ].map(
        ([label, issues]) =>
          Array.isArray(issues) &&
          issues.length > 0 && (
            <section className="grid gap-2 text-sm" key={String(label)}>
              <h3 className="font-semibold">{String(label)}</h3>
              <ul className="list-disc pl-5">
                {issues.map((issue, index) => (
                  <li key={index}>
                    {issue.message ?? issue.code}
                    {issue.path ? ` · ${issue.path}` : ''}
                  </li>
                ))}
              </ul>
            </section>
          ),
      )}
      {review.functions.map(({ before, after }, index) => {
        const oldSource =
          review.artifacts?.[before?.source_digest ?? before?.version?.digest ?? ''] ?? '';
        const newSource =
          review.artifacts?.[after?.source_digest ?? after?.version?.digest ?? ''] ?? '';
        const oldBindings = before?.connections ?? {};
        const newBindings = after?.connections ?? {};
        const names = [...new Set([...Object.keys(oldBindings), ...Object.keys(newBindings)])];
        const pin = after?.execution?.environment;
        const deprecated = after?.environment?.status === 'deprecated';
        return (
          <section key={index} className="grid gap-2 border-t border-border pt-3 text-sm">
            <h3 className="font-semibold">{after?.node ?? before?.node}</h3>
            <p>
              {before?.version
                ? `Version ${before.version.version}`
                : before
                  ? 'Inline code'
                  : 'New step'}
              {' → '}
              {after?.version
                ? `version ${after.version.version}`
                : after
                  ? 'inline code'
                  : 'removed'}
            </p>
            {pin && (
              <dl className="grid gap-1">
                <div>
                  <dt className="inline font-medium">Runtime </dt>
                  <dd className="inline">
                    {pin.profile} · {pin.release}
                  </dd>
                </div>
                <div>
                  <dt className="inline font-medium">Environment </dt>
                  <dd className="inline">
                    {after.environment?.name ?? pin.environment_id} v{pin.environment_version}
                  </dd>
                </div>
                <div>
                  <dt className="inline font-medium">Image digest </dt>
                  <dd className="inline break-all font-mono text-xs">{pin.image_digest}</dd>
                </div>
              </dl>
            )}
            {deprecated && (
              <p role="status">
                Deprecated.
                {after.environment?.replacement && ` Use ${after.environment.replacement}.`}
                {after.environment?.removal_at &&
                  ` Planned removal ${after.environment.removal_at}.`}
              </p>
            )}
            {(oldSource || newSource) && (
              <details open={index === 0}>
                <summary className="cursor-pointer font-medium">Code and header diff</summary>
                <FunctionCode
                  source={newSource}
                  original={oldSource}
                  readOnly
                  language={
                    (pin?.profile ?? before?.execution?.environment.profile)?.startsWith(
                      'python',
                    ) || (newSource || oldSource).trimStart().startsWith('"""')
                      ? 'python'
                      : 'typescript'
                  }
                />
              </details>
            )}
            {(['inputs', 'outputs'] as const).some(
              (key) => JSON.stringify(before?.[key]) !== JSON.stringify(after?.[key]),
            ) && (
              <details>
                <summary className="cursor-pointer font-medium">Contract changes</summary>
                <pre className="whitespace-pre-wrap break-all text-xs">
                  {JSON.stringify(
                    {
                      before: { inputs: before?.inputs, outputs: before?.outputs },
                      after: { inputs: after?.inputs, outputs: after?.outputs },
                    },
                    null,
                    2,
                  )}
                </pre>
              </details>
            )}
            <h4 className="font-medium">Connection changes</h4>
            {names.length ? (
              <ul className="grid gap-1">
                {names.map((name) => {
                  const old = oldBindings[name];
                  const next = newBindings[name];
                  const change = connectionChange(old, next);
                  return (
                    <li key={name}>
                      <details>
                        <summary className="cursor-pointer">
                          {name} · {change}
                        </summary>
                        <pre className="whitespace-pre-wrap break-all text-xs">
                          {JSON.stringify({ before: old, after: next }, null, 2)}
                        </pre>
                      </details>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-fg-muted">No connections.</p>
            )}
          </section>
        );
      })}
    </div>
  );
}

export function PublishReview({
  runbook,
  project,
  etag,
  revision,
  canConfirm,
  onClose,
  onPublished,
  onReload,
}: {
  runbook: string;
  project?: string;
  etag: string;
  revision: number | null;
  canConfirm: boolean;
  onClose: () => void;
  onPublished: (version: Schemas['PublishedVersionView']) => void;
  onReload: () => void;
}) {
  const [message, setMessage] = useState<string>();
  const [proposal, setProposal] = useState<Schemas['PublishProposalAccepted']>();
  const [stale, setStale] = useState(false);
  const [draftChanged, setDraftChanged] = useState(false);
  const attempt = useRef<{ token: string; key: string }>(null);
  const review = useQuery({
    queryKey: ['function-publish-review', runbook, etag],
    queryFn: () => functionApi.prepare(runbook, etag),
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const confirm = useMutation({
    mutationFn: (token: string) => {
      if (attempt.current?.token !== token) attempt.current = { token, key: crypto.randomUUID() };
      return functionApi.confirm(runbook, etag, token, attempt.current.key);
    },
    onSuccess(result) {
      if ('proposal_id' in result) setProposal(result);
      else onPublished(result);
    },
    onError(error) {
      if (
        error instanceof ApiError &&
        (error.code === 'function.review_stale' || error.status === 412)
      ) {
        setStale(true);
        setDraftChanged(error.status === 412);
        setMessage(
          'The saved draft or its dependencies changed. Refresh the review before publishing.',
        );
      } else {
        setMessage(functionError(error));
      }
    },
  });
  const token = review.data?.review_token;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !confirm.isPending) onClose();
      }}
    >
      <DialogContent className="max-h-[90vh] max-w-5xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Review and publish</DialogTitle>
          <DialogDescription>
            Review the exact function pins and connections for draft revision{' '}
            {revision ?? 'current'}.
          </DialogDescription>
        </DialogHeader>
        {review.isFetching && <p role="status">Preparing review…</p>}
        {review.isError && <p role="alert">{functionError(review.error)}</p>}
        {review.data && <FunctionReviewDetails review={review.data} />}
        {project && (
          <Link
            className="text-sm underline"
            to="/p/$project/publish-proposals"
            params={{ project }}
          >
            Publication approvals
          </Link>
        )}
        {proposal ? (
          <p role="status">
            Approval requested.{' '}
            {project && (
              <Link
                className="underline"
                to="/p/$project/publish-proposals/$proposal"
                params={{ project, proposal: proposal.proposal_id }}
              >
                Open approval
              </Link>
            )}
          </p>
        ) : review.data?.disposition === 'proposal' ? (
          <p role="status">Confirmation sends this revision to a project admin for approval.</p>
        ) : review.data?.disposition === 'direct' ? (
          <p role="status">Confirmation publishes this revision.</p>
        ) : null}
        {!canConfirm && <p role="status">This account needs permission to publish functions.</p>}
        {message && <p role="alert">{message}</p>}
        <DialogFooter>
          <Button variant="secondary" disabled={confirm.isPending} onClick={onClose}>
            Close
          </Button>
          {review.isError || stale ? (
            <Button
              disabled={review.isFetching}
              onClick={async () => {
                if (
                  draftChanged ||
                  (review.error instanceof ApiError && review.error.status === 412)
                ) {
                  onReload();
                  return;
                }
                const refreshed = await review.refetch();
                if (refreshed.isSuccess) {
                  setStale(false);
                  setMessage(undefined);
                }
              }}
            >
              {draftChanged || (review.error instanceof ApiError && review.error.status === 412)
                ? 'Reload draft'
                : 'Refresh review'}
            </Button>
          ) : null}
          <Button
            disabled={
              !token ||
              stale ||
              review.isFetching ||
              !canConfirm ||
              confirm.isPending ||
              Boolean(proposal)
            }
            onClick={() => {
              if (token) {
                setMessage(undefined);
                confirm.mutate(token);
              }
            }}
          >
            {confirm.isPending
              ? 'Submitting…'
              : review.data?.disposition === 'proposal'
                ? 'Request approval'
                : 'Publish reviewed version'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
