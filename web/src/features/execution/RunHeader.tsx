import { useEffect, useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { FramedCard, PageHeader } from '../../ui/layout';
import { inputValue } from './inputValue';
import type { Schemas } from '../../api/client';
import { cn } from '../../ui/primitives/cn';
import { StatusPill } from '../../ui/status';
import { useOrgContext } from '../context/OrgContext';
import type { DirectoryNames } from '../context/names';
import { runbookQueryOptions } from '../editor/hooks';
import { principalActor } from '../home/model';
import { duration } from './overlay';
import type { LiveStatus } from './live';

type ExecutionView = Schemas['ExecutionView'];

/** Re-render every `ms` (an open run's elapsed time). */
function useNow(ms: number, active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms, active]);
  return now;
}

/** Why a step needs a person, for the run header's attention list. */
export function needsAttentionBecause(reason: 'outcome_unknown' | 'unclaimed'): string {
  return reason === 'outcome_unknown'
    ? 'a write may or may not have happened; check it, then resolve the step'
    : 'no agent or runner has claimed it';
}

/** Why a run ended, in words; nothing when the status says it all. */
export function stoppedBecause(reason: string | null | undefined): string | null {
  switch (reason) {
    case null:
    case undefined:
    case '':
    case 'cancelled':
      return null;
    case 'limit.step_runs_exceeded':
      return 'it reached this server’s limit on steps per run.';
    case 'timeout':
      return 'it ran out of time.';
    case 'limit.run_size_exceeded':
      return 'its record grew past this server’s size limit.';
    case 'execution.outputs_too_large':
      return 'its outputs were too large to keep.';
    default:
      return reason;
  }
}

export function startedBy(header: ExecutionView, names: DirectoryNames): string | null {
  if (header.parent) return 'Parent run';
  if (!header.created_by) return null;
  const actor = principalActor(header.created_by, names.nameOf);
  switch (actor.kind) {
    case 'person':
      return actor.label;
    case 'agent':
      return header.created_by.startsWith('agent:usr_') ? actor.label : `Agent ${actor.label}`;
    case 'service':
      return 'Service token (API, CLI or webhook)';
    case 'run':
      return 'Parent run';
    default:
      return actor.label;
  }
}

function clock(ms: number): string {
  return new Date(ms).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const LIVE_WORDS: Record<LiveStatus, string> = {
  connecting: 'Connecting…',
  live: 'Live',
  reconnecting: 'Reconnecting…',
  polling: 'Polling for updates',
  closed: 'Updating…',
  expired: 'History expired',
};

export function LiveIndicator({ status, terminal }: { status: LiveStatus; terminal: boolean }) {
  const word = terminal ? 'Ended' : LIVE_WORDS[status];
  return (
    <span
      data-slot="live-indicator"
      data-live={!terminal && status === 'live' ? true : undefined}
      className="inline-flex items-center gap-1.5 text-xs text-fg-muted print:hidden"
    >
      <span
        aria-hidden="true"
        className={cn(
          'size-1.5 rounded-full',
          !terminal && status === 'live'
            ? 'bg-mint motion-safe:animate-pulse'
            : !terminal && (status === 'polling' || status === 'reconnecting')
              ? 'bg-warning'
              : 'bg-border-strong',
        )}
      />
      <span role="status">{word}</span>
    </span>
  );
}

function Progress({ done, total, skipped }: { done: number; total: number; skipped: number }) {
  const label =
    `${Math.min(done, total)} of ${total} ${total === 1 ? 'step' : 'steps'}` +
    (skipped ? `, ${skipped} skipped` : '');
  const percent = total > 0 ? Math.round((Math.min(done, total) / total) * 100) : 100;
  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={Math.min(done, total)}
        aria-label={skipped ? label : label + ' done'}
        className="relative h-1.5 w-28 overflow-hidden rounded-full bg-hover"
      >
        <span
          className="absolute inset-y-0 left-0 rounded-full bg-accent transition-[width] duration-500"
          style={{ width: `${percent}%` }}
        />
      </span>
      <span className="text-xs tabular-nums text-fg-muted">{label}</span>
    </span>
  );
}

export function RunHeader({
  header,
  live,
  terminal,
  actions,
}: {
  header: ExecutionView;
  live: LiveStatus;
  terminal: boolean;
  actions: ReactNode;
}) {
  return (
    <header data-slot="run-header">
      <PageHeader
        className="mb-3"
        title={header.title}
        status={
          <>
            {header.test_root_id && (
              <>
                <span className="rounded bg-surface-muted px-2 py-1 text-sm font-semibold">
                  Test
                </span>
                {header.expires_at_ms != null && (
                  <span className="text-sm">
                    Expires {new Date(header.expires_at_ms).toLocaleString()}
                  </span>
                )}
              </>
            )}
            <StatusPill status={header.status} />
            <LiveIndicator status={live} terminal={terminal} />
          </>
        }
        actions={
          <div
            data-slot="run-actions"
            className="flex min-w-0 flex-wrap items-center gap-2 print:hidden"
          >
            {actions}
          </div>
        }
      />
    </header>
  );
}

export function RunNotices({ header }: { header: ExecutionView }) {
  return (
    <>
      {header.attention_steps?.length ? (
        <div
          className="rounded-md border border-warning px-3 py-2 text-sm"
          role="status"
          aria-label="Steps needing attention"
        >
          <p className="font-medium">Needs attention</p>
          <ul className="mt-1 grid gap-1 text-fg-muted">
            {header.attention_steps.map((step) => (
              <li key={step.step_run_id}>
                <a
                  className="underline"
                  href={'?view=graph&step=' + encodeURIComponent(step.step_run_id)}
                >
                  {step.title}
                </a>{' '}
                · {needsAttentionBecause(step.reason)} · since {clock(step.since_at_ms)}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {header.overdue_steps?.length ? (
        <div
          className="rounded-md border border-border px-3 py-2 text-sm"
          aria-label="Overdue steps"
        >
          <p className="font-medium">Overdue steps</p>
          <ul className="mt-1 grid gap-1 text-fg-muted">
            {header.overdue_steps.map((step) => (
              <li key={step.path}>
                {step.title} · due {clock(step.due_at_ms)}
                {step.step_run_id ? '' : ' · has yet to open'}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[82px_minmax(0,1fr)] gap-2">
      <dt className="text-fg-muted">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function slackLink(value: string | null | undefined, label: string) {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.port ||
      !(url.hostname === 'slack.com' || url.hostname.endsWith('.slack.com')) ||
      !url.pathname.startsWith('/archives/')
    )
      return null;
    return (
      <a
        className="text-sm text-accent hover:underline"
        href={url.href}
        target="_blank"
        rel="noopener noreferrer"
      >
        {label}
      </a>
    );
  } catch {
    return null;
  }
}

export function RunDetails({
  header,
  outputs,
  names,
  terminal,
  skipped,
}: {
  header: ExecutionView;
  outputs?: Schemas['ExecutionDocumentView']['outputs'];
  names: DirectoryNames;
  terminal: boolean;
  skipped: number;
}) {
  const { projects } = useOrgContext();
  const project = projects.find((p) => p.id === header.project_id);
  const runbook = useQuery({
    ...runbookQueryOptions(header.runbook_id ?? ''),
    enabled: Boolean(header.runbook_id),
    staleTime: 60_000,
    retry: false,
  });
  const latest = runbook.data?.latest_version ?? null;
  const now = useNow(15_000, !terminal);
  const start = header.started_at_ms ?? header.created_at_ms ?? null;
  const end = header.completed_at_ms ?? null;
  const who = startedBy(header, names);
  const question = slackLink(header.slack_question_url, 'Slack question');
  const reply = slackLink(header.slack_reply_url, 'Slack reply');
  const inputs = Object.entries(header.inputs).filter(
    ([key, value]) => !(question && key === 'question_link' && value === header.slack_question_url),
  );
  const fields = Object.entries(header.fields);
  const runbookLabel =
    runbook.data?.title || (header.runbook_slug ?? header.runbook_id ?? 'runbook');
  const version =
    header.runbook_version != null
      ? `v${header.runbook_version}`
      : header.test_root_id
        ? 'saved draft'
        : 'preview version';
  const older = header.runbook_version != null && latest != null && latest > header.runbook_version;

  return (
    <div className="min-w-0 space-y-[18px] wrap-anywhere print:order-first">
      <FramedCard title="Details" bodyClassName="px-4 py-3.5 text-sm leading-5">
        <dl className="space-y-2">
          <Detail label="Runbook">
            {project && header.runbook_id ? (
              <Link
                to="/p/$project/runbooks/$rb"
                params={{ project: project.slug, rb: header.runbook_id }}
                className="text-accent underline-offset-2 hover:underline"
              >
                {runbookLabel}
              </Link>
            ) : (
              runbookLabel
            )}
          </Detail>
          <Detail label="Version">
            {version}
            {older ? (
              <span data-slot="older-version" className="block text-xs text-fg-muted">
                Older version · latest is v{latest}
              </span>
            ) : null}
          </Detail>
          {who ? <Detail label="Started by">{who}</Detail> : null}
          {header.status === 'queued' ? (
            <Detail label="Queued">
              Waiting for a concurrency slot
              {header.created_at_ms != null ? ` · queued ${clock(header.created_at_ms)}` : ''}
            </Detail>
          ) : start != null ? (
            <>
              <Detail label="Started">{clock(start)}</Detail>
              <Detail label="Duration">
                {end != null
                  ? duration(end - start)
                  : terminal
                    ? 'Unknown'
                    : `${duration(now - start)} so far`}
              </Detail>
            </>
          ) : null}
          {header.parent ? (
            <Detail label="Parent">
              <a href={`/x/${header.parent.execution_id}`} className="text-accent hover:underline">
                Parent run (step {header.parent.step})
              </a>
            </Detail>
          ) : null}
          {header.continued_from ? (
            <a href={'/x/' + header.continued_from} className="text-accent">
              Continued from an earlier run
            </a>
          ) : null}
          {header.rerun_of ? (
            <Detail label="Source">
              <a href={`/x/${header.rerun_of}`} className="text-accent hover:underline">
                Rerun of an earlier run
              </a>
            </Detail>
          ) : null}
          {reply && (
            <Detail label="Activity">
              {slackLink(header.slack_reply_url, 'Replied in Slack')}
            </Detail>
          )}
          <Detail label="Run ID">
            <span className="font-mono text-xs">{header.id}</span>
          </Detail>
        </dl>
        {header.progress && header.progress.total > 0 ? (
          <div className="mt-3 border-t border-border pt-2">
            <Progress skipped={skipped} done={header.progress.done} total={header.progress.total} />
          </div>
        ) : null}
        {header.status !== 'failed' && stoppedBecause(header.terminal_reason) ? (
          <p data-testid="terminal-reason" className="mt-2">
            Stopped: {stoppedBecause(header.terminal_reason)}
          </p>
        ) : null}
      </FramedCard>
      {question || inputs.length + fields.length > 0 ? (
        <FramedCard title="Inputs" bodyClassName="px-4 py-3.5">
          {question}
          <dl data-slot="run-inputs" className="space-y-2.5 text-xs leading-5">
            {[...inputs, ...fields].map(([key, value], index) => {
              const field = index >= inputs.length;
              return (
                <div key={`${field}-${key}`}>
                  <dt className="text-fg-muted">
                    {key}
                    {field ? ' (field)' : ''}
                  </dt>
                  <dd className="break-words font-mono">{inputValue(key, value)}</dd>
                </div>
              );
            })}
          </dl>
        </FramedCard>
      ) : null}
      {reply || outputs ? (
        <FramedCard title="Outputs" bodyClassName="px-4 py-3.5">
          {reply}
          <dl className="space-y-2.5 text-xs leading-5">
            {Object.entries(outputs ?? {}).map(([key, value]) => (
              <div key={key}>
                <dt className="text-fg-muted">{key}</dt>
                <dd className="whitespace-pre-wrap break-words font-mono">
                  {inputValue(key, value)}
                </dd>
              </div>
            ))}
          </dl>
        </FramedCard>
      ) : null}
    </div>
  );
}
