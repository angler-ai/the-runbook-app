import { DiffView } from '../../ui/lists/DiffView';
import { Fragment, type ReactNode } from 'react';
import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { Button } from '../../ui/primitives/button';
import {
  runnerError,
  runnerQueryOptions,
  useRunnerMutation,
  type RunnerStatus,
  type Row,
} from '../runner/api';
import { sentenceCase } from '../runner/presentation';
import type { Proposal } from './Proposals';

type Detail = Proposal & {
  review_digest: string;
  can_withdraw: boolean;
  review?: { before: Row; after: Row };
};
type Action = 'approve' | 'reject' | 'withdraw';
const reasonText: Record<string, string> = {
  proposer_permissions_changed: 'Agent permissions changed after this was proposed.',
  classifier_changed: 'The review rules changed after this was proposed.',
  policy_changed: 'The organization changed its agent policy.',
  target_removed: 'This resource was removed.',
  expiry_changed: 'The review period changed.',
  review_changed: 'The reviewed details changed.',
  'runner.resource_changed': 'A referenced resource changed or was revoked.',
  'runner.name_conflict': 'The name or ID is already in use.',
};
function Values({ before, after }: { before: Row; after: Row }) {
  const create = Object.keys(before).length === 0;
  const names = { ...(after.reference_names as Row), ...(after.credential_names as Row) };
  function format(value: unknown): string {
    if (typeof value === 'string')
      return Object.hasOwn(names, value) ? String(names[value]) + ' (' + value + ')' : value;
    if (Array.isArray(value)) return value.map(format).join('\n') || 'None';
    if (value && typeof value === 'object')
      return Object.entries(value)
        .map(([key, v]) => sentenceCase(key.replaceAll('_', ' ')) + ' · ' + format(v))
        .join('\n');
    return value == null ? '—' : String(value);
  }
  function fields(left: Row, right: Row): ReactNode {
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].map((key) => {
      const old = left[key],
        next = right[key];
      if (
        ['reference_names', 'credential_names', 'target_name'].includes(key) ||
        JSON.stringify(old) === JSON.stringify(next)
      )
        return null;
      if (key === 'config')
        return <Fragment key={key}>{fields((old ?? {}) as Row, (next ?? {}) as Row)}</Fragment>;
      const tools = ['mcp', 'tools', 'manual_tools'].includes(key);
      const items = (v: unknown) => (Array.isArray(v) ? v : []);
      const changes = tools
        ? ([
            ['Added', items(next), items(old)],
            ['Removed', items(old), items(next)],
          ] as const)
        : [];
      return (
        <div key={key}>
          <dt className="font-medium">
            {key === 'mcp' ? 'Connected tools' : sentenceCase(key.replaceAll('_', ' '))}
          </dt>
          <dd className="min-w-0">
            {key === 'ceiling' && (
              <p className="text-fg-muted">
                The agent can use only the resources and permissions listed in the new ceiling,
                subject to live access checks.
              </p>
            )}
            {tools ? (
              changes.map(([label, from, to]) => {
                const delta = from.filter(
                  (v) => !to.some((w) => JSON.stringify(v) === JSON.stringify(w)),
                );
                return delta.length ? (
                  <div key={label}>
                    {label}
                    <ul className="list-disc pl-5">
                      {delta.map((v, i) => (
                        <li key={i} className="whitespace-pre-wrap break-words">
                          {format(v)}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null;
              })
            ) : !create && ['instructions', 'description'].includes(key) ? (
              <DiffView before={String(old ?? '')} after={String(next ?? '')} />
            ) : (
              <div className={create ? '' : 'grid gap-2 sm:grid-cols-2'}>
                {(create ? [next] : [old, next]).map((v, i) => (
                  <div key={i} className="min-w-0">
                    {!create && (
                      <span className="text-xs text-fg-muted">{i ? 'After' : 'Before'}</span>
                    )}
                    <div className="whitespace-pre-wrap break-words rounded-md border border-border bg-surface-raised p-2 text-xs">
                      {format(v)}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </dd>
        </div>
      );
    });
  }
  return (
    <>
      <dl className="grid min-w-0 gap-3">{fields(before, after)}</dl>
      <details>
        <summary>Show raw</summary>
        <pre className="whitespace-pre-wrap break-words">
          {JSON.stringify({ before, after }, null, 2)}
        </pre>
      </details>
    </>
  );
}
export function ConfigReview({
  inline = false,
  item,
  status,
  proposer,
  sponsor,
}: {
  inline?: boolean;
  item: Proposal;
  status: RunnerStatus;
  proposer: string;
  sponsor?: string;
}) {
  const hash = useLocation({ select: (loc) => loc.hash });
  const [open, setOpen] = useState(inline || hash === item.id);
  const path = '/proposals/' + item.id;
  const query = useQuery({ ...runnerQueryOptions<Detail>(status, path, open), gcTime: 0 });
  const decision = useRunnerMutation(status);
  const keys = useRef(new Map<Action, string>());
  const data = query.data;
  const [message, setMessage] = useState('');
  async function decide(action: Action) {
    if (!data) return;
    const key = keys.current.get(action) ?? crypto.randomUUID();
    keys.current.set(action, key);
    try {
      const withdraw = action === 'withdraw';
      await decision.mutateAsync({
        method: withdraw ? 'PATCH' : 'POST',
        path: withdraw ? path : path + '/' + action,
        key,
        body: { review_digest: data.review_digest, ...(withdraw ? { action } : {}) },
      });
      setMessage(
        action === 'withdraw'
          ? 'Proposal withdrawn.'
          : action === 'approve'
            ? 'Proposal approved.'
            : 'Proposal rejected.',
      );
    } catch {
      await query.refetch();
    }
  }
  return (
    <details
      id={inline ? undefined : item.id}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="min-w-48 max-w-3xl whitespace-normal"
    >
      <summary className="cursor-pointer text-accent">Review changes</summary>
      <div className="mt-2 grid gap-3 text-sm">
        {open && query.isLoading && <p role="status">Loading review…</p>}
        {query.error && <p role="alert">{runnerError(query.error)}</p>}
        {data && (
          <>
            <p className="text-fg-muted">
              {String(
                data.review?.after.target_name ??
                  data.review?.after.name ??
                  data.review?.before.name ??
                  'Runner configuration',
              )}{' '}
              · Proposed by {proposer} {sponsor && ' · Sponsored by ' + sponsor} ·{' '}
              {data.expires_at && 'Expires ' + new Date(data.expires_at).toLocaleString()}
            </p>
            {data.status !== 'stale' && (
              <p>
                {data.reason ||
                  (Array.isArray(data.diff.reasons)
                    ? data.diff.reasons
                        .map((r) => sentenceCase(String(r).replaceAll('_', ' ')))
                        .join(', ')
                    : '')}
              </p>
            )}
            {data.review ? (
              <Values {...data.review} />
            ) : (
              <p>
                Changed fields include{' '}
                {Array.isArray(data.diff.fields) ? data.diff.fields.join(', ') : 'configuration'}. A
                browser session with admin access is required to see the values.
              </p>
            )}
            {data.status !== 'open' ? (
              <p role="status">
                {data.status === 'stale'
                  ? (reasonText[data.reason ?? ''] ?? 'The configuration changed after review.') +
                    ' Submit a new proposal.'
                  : data.status === 'expired'
                    ? 'This proposal expired.'
                    : 'Already ' + data.status + '.'}
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {(['approve', 'reject', 'withdraw'] as const).map((action) =>
                  (action === 'withdraw' ? data.can_withdraw : data.review) ? (
                    <Button
                      key={action}
                      variant={action === 'approve' ? 'primary' : 'secondary'}
                      disabled={
                        decision.isPending ||
                        !!message ||
                        (inline && (query.isError || query.isFetching))
                      }
                      onClick={() => void decide(action)}
                    >
                      {sentenceCase(action)}
                    </Button>
                  ) : null,
                )}
              </div>
            )}
          </>
        )}
        {message && <p role="status">{message}</p>}
        {decision.error && (
          <p role="alert" className="text-danger">
            {runnerError(decision.error)}
          </p>
        )}
      </div>
    </details>
  );
}
