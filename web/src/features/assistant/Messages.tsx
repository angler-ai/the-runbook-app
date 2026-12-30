import { lazy, Suspense, useId, useState } from 'react';
import { ArrowUpRight, Check, CircleAlert, LoaderCircle, TriangleAlert } from 'lucide-react';
import { useExecution } from '../../api/hooks';
import { Checkbox } from '../../ui/primitives/checkbox';
import { actionDetails, ActionFields, ActionResult } from './ActionFields';
import { actionSummary } from './actionSummary';
import { ActionDiff } from './ActionDiff';
import { Button } from '../../ui/primitives/button';
import { StatusPill } from '../../ui/status/StatusPill';
import { ConfirmDialog } from '../../ui/actions/ConfirmDialog';
import { sentenceCase } from '../runner/presentation';
import { money } from '../analytics/format';
import { safeUrl } from '../../lib/appUrl';
import { AssistantMarkdown } from './AssistantMarkdown';
import { subjectLabel } from './SubjectPicker';
import { replyStatus } from './replyStatus';
import type { Action, Block, Conversation, Decision } from './types';

const ApprovalCard = lazy(() => import('./ApprovalCard'));
const RunbookCard = lazy(() => import('./RunbookCard'));
interface Controls {
  disabled: boolean;
  readOnly?: boolean;
  decide?: (id: string, decision: Decision) => void;
}

const states = {
  pending: 'Waiting for confirmation',
  running: 'Applying change…',
  succeeded: 'Change applied',
  failed: 'Change failed',
  dismissed: 'Dismissed',
  expired: 'Expired. Ask again to review a new action.',
};
function ActionCard({ action, disabled, decide }: Controls & { action: Action }) {
  const href = safeUrl(action.result?.href) ?? safeUrl(action.href);
  const danger = action.destructive;
  const summary = actionSummary(action);
  const { fields, warnings, invalid } = actionDetails(action);
  const checkboxId = useId();
  const [reviewed, setReviewed] = useState(false);
  const confirmDisabled = disabled || invalid || (warnings.length > 0 && !reviewed);
  return (
    <section
      aria-label={action.title}
      className={
        'grid min-w-0 gap-3 rounded-xl border bg-surface p-3.5 shadow-card ' +
        (danger ? 'border-verdict-fail-border' : 'border-edge')
      }
    >
      <div>
        {danger && (
          <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-verdict-fail-fg">
            <TriangleAlert className="size-4" /> Destructive change
          </p>
        )}
        <h3 className="font-semibold">{sentenceCase(action.title)}</h3>
        {action.status === 'pending' && <p className="mt-1 text-fg-muted">{summary}</p>}
      </div>
      {!!fields.length && (
        <div className="min-w-0 rounded-lg bg-surface-raised p-2.5">
          <ActionFields action={action} fields={fields} />
        </div>
      )}
      {action.diff && <ActionDiff tool={action.tool} diff={action.diff} />}
      {invalid && (
        <p className="text-verdict-fail-fg">
          The publication review is incomplete. Open the runbook to review the change.
        </p>
      )}
      {!!warnings.length && (
        <div className="grid min-w-0 gap-3 rounded-lg border border-verdict-warn-border bg-verdict-warn-bg p-3 text-verdict-warn-fg">
          <ActionFields fields={warnings} warning />
          {action.status === 'pending' && decide && !invalid && (
            <label htmlFor={checkboxId} className="flex items-center gap-2 font-medium">
              <Checkbox
                id={checkboxId}
                checked={reviewed}
                disabled={disabled}
                onCheckedChange={(value) => setReviewed(value === true)}
              />
              I’ve reviewed the warnings
            </label>
          )}
        </div>
      )}
      <div
        className={action.status === 'failed' ? 'text-verdict-fail-fg' : 'text-xs text-fg-muted'}
      >
        {states[action.status]}
        <ActionResult action={action} />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {action.status === 'pending' && decide && (
          <>
            {danger ? (
              <ConfirmDialog
                destructive
                title={action.title}
                description={summary}
                confirmDisabled={confirmDisabled}
                onConfirm={() => decide(action.id, 'confirm')}
                trigger={
                  <Button variant="destructive" disabled={confirmDisabled}>
                    Confirm
                  </Button>
                }
              />
            ) : (
              <Button disabled={confirmDisabled} onClick={() => decide(action.id, 'confirm')}>
                Confirm
              </Button>
            )}
            <Button
              variant="secondary"
              disabled={disabled}
              onClick={() => decide(action.id, 'dismiss')}
            >
              Dismiss
            </Button>
          </>
        )}
        {href && (
          <Button asChild variant="link" size="sm" className="ml-auto">
            <a href={href}>
              Open page
              <ArrowUpRight />
            </a>
          </Button>
        )}
      </div>
    </section>
  );
}
function Run({ id }: { id: string }) {
  const run = useExecution(id);
  if (!run.data) return <p>{run.isError ? 'Run unavailable' : 'Loading run…'}</p>;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong>{run.data.title}</strong>
      <StatusPill status={run.data.status} />
    </div>
  );
}
function MessageBlock({ block, ...controls }: Controls & { block: Block }) {
  switch (block.type) {
    case 'text':
      return <AssistantMarkdown text={block.text} />;
    case 'tool': {
      const Icon =
        block.status === 'failed' ? CircleAlert : block.status === 'done' ? Check : LoaderCircle;
      return (
        <p className="flex items-center gap-2 text-xs text-fg-muted">
          <Icon
            aria-hidden
            className={
              'size-3.5 shrink-0 ' + (block.status === 'running' ? 'motion-safe:animate-spin' : '')
            }
          />
          {sentenceCase(block.title || block.name)} · {block.status}
        </p>
      );
    }
    case 'action':
      return <ActionCard key={block.action.id} action={block.action} {...controls} />;
    case 'card': {
      const { card } = block;
      if (card.kind === 'approval' && controls.readOnly) {
        const href = safeUrl(card.href);
        return href ? (
          <a className="text-accent underline" href={href}>
            Open {card.approval} approval
          </a>
        ) : (
          <p>Approval</p>
        );
      }
      if (card.kind === 'approval') return <ApprovalCard card={card} />;
      const href = safeUrl(card.href);
      return (
        <section className="grid min-w-0 gap-3 rounded-xl border border-edge p-3.5">
          {card.kind === 'run' ? <Run id={card.execution_id} /> : <RunbookCard card={card} />}
          {href && (
            <a className="w-fit text-accent underline" href={href}>
              Open {card.kind}
            </a>
          )}
        </section>
      );
    }
  }
}

// A tool can finish preparing a change while the change itself is still
// pending, dismissed or refused. Let the card carry the status in that case.
// Stored replies and live streams can put the tool on either side of the card.
function visibleBlocks(blocks: Block[]) {
  const proposals = new Set(blocks.flatMap((b) => (b.type === 'action' ? [b.action.tool] : [])));
  return blocks.filter((b) => b.type !== 'tool' || b.status !== 'done' || !proposals.has(b.name));
}

function hasMultipleModels({ messages }: Conversation) {
  let first: string | undefined;
  for (const { role, model } of messages) {
    if (role !== 'assistant' || !model) continue;
    first ??= model;
    if (first !== model) return true;
  }
  return false;
}

export default function Messages({
  conversation,
  liveNotice,
  ...controls
}: Controls & { conversation: Conversation; liveNotice?: string }) {
  const [limit, setLimit] = useState(50);
  const earlier = conversation.messages.length - limit;
  const last = conversation.messages.at(-1);
  const showModels = hasMultipleModels(conversation);
  return (
    <div role="region" aria-label="Conversation" className="grid min-w-0 gap-5 wrap-anywhere">
      {earlier > 0 && (
        <Button size="sm" variant="secondary" onClick={() => setLimit(limit + 50)}>
          Show earlier messages ({earlier})
        </Button>
      )}
      {conversation.messages.slice(-limit).map((message) => (
        <article
          key={message.id}
          aria-label={message.role === 'user' ? 'You' : 'Assistant'}
          className={
            message.role === 'user'
              ? 'ml-6 min-w-0 justify-self-end rounded-2xl rounded-br-md bg-surface-raised px-3.5 py-2 whitespace-pre-wrap'
              : 'grid min-w-0 gap-3'
          }
        >
          {message.role === 'user' && message.subject && (
            <p className="mb-1 text-xs font-medium text-fg-muted">
              {subjectLabel(message.subject)}
            </p>
          )}
          {visibleBlocks(message.blocks).map((block, i) => (
            <Suspense key={i} fallback={<p role="status">Loading…</p>}>
              {message.role === 'user' && block.type === 'text' ? (
                block.text
              ) : (
                <MessageBlock block={block} {...controls} />
              )}
            </Suspense>
          ))}
          {/* The panel already announces the live notice below this reply. */}
          {message.termination &&
            (message !== last || liveNotice !== replyStatus[message.termination]) && (
              <p className="flex items-start gap-2 text-xs text-fg-muted">
                <CircleAlert aria-hidden className="size-4 shrink-0" />
                {replyStatus[message.termination]}
              </p>
            )}
          {message.cost_usd != null && (
            <p className="text-xs text-fg-muted">
              {money(message.cost_usd)}
              {showModels && message.model ? ' · ' + message.model : ''}
            </p>
          )}
        </article>
      ))}
    </div>
  );
}
