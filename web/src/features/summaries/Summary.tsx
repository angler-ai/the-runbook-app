import { LoaderCircle, RefreshCw, Sparkles } from 'lucide-react';
import type { ReactNode } from 'react';
import { FramedCard } from '../../ui/layout';
import { Button } from '../../ui/primitives/button';
import { cn } from '../../ui/primitives/cn';
import { AssistantMarkdown } from '../assistant/AssistantMarkdown';
import { useNow } from '../home/hooks';
import { summaryError } from './errors';
import type { SummaryState } from './useSummary';

function age(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes + ' min ago';
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours + ' hr ago';
  const days = Math.floor(hours / 24);
  return days + (days === 1 ? ' day ago' : ' days ago');
}

/** The page header's button. A repeat costs nothing while the page's facts are unchanged. */
export function SummarizeButton({ state, className }: { state: SummaryState; className?: string }) {
  if (!state.enabled) return null;
  const { working, start } = state;
  return (
    <Button
      variant="secondary"
      id={state.buttonId}
      // `disabled` would drop keyboard focus.
      aria-disabled={working}
      className={cn('aria-disabled:text-fg-muted', className)}
      onClick={() => !working && void start()}
    >
      {working ? (
        <LoaderCircle aria-hidden="true" className="motion-safe:animate-spin" />
      ) : (
        <Sparkles aria-hidden="true" />
      )}
      {working ? 'Summarizing…' : 'Summarize'}
    </Button>
  );
}

export function SummaryCard({
  state,
  className,
  scope,
}: {
  state: SummaryState;
  className?: string;
  /** A control for what the summary covers, where a page has a choice. */
  scope?: ReactNode;
}) {
  const now = useNow();
  if (!state.enabled) return null;
  const { summary, working, ready, failed, error, start, dismiss } = state;
  return (
    <>
      <p role="status" className="sr-only">
        {working ? 'Summarizing…' : ready ? 'Summary ready.' : ''}
      </p>
      {(summary || working || failed) && (
        <div data-slot="summary" className={className}>
          <FramedCard
            title="Summary"
            icon={<Sparkles className="text-accent" />}
            bodyClassName="grid gap-3 px-4 py-3.5"
            action={
              <div className="flex flex-wrap items-center gap-1">
                {scope}
                <Button
                  size="sm"
                  variant="ghost"
                  aria-disabled={working}
                  onClick={() => !working && void start({ refresh: Boolean(summary) })}
                >
                  <RefreshCw
                    aria-hidden="true"
                    className={working ? 'motion-safe:animate-spin' : undefined}
                  />
                  {failed ? 'Try again' : 'Refresh'}
                </Button>
                <Button size="sm" variant="ghost" onClick={dismiss}>
                  Dismiss
                </Button>
              </div>
            }
          >
            {failed && (
              <p role="alert" className="text-danger-text">
                {summaryError(error)}
              </p>
            )}
            {summary ? (
              <>
                <AssistantMarkdown text={summary.text} />
                <p className="text-xs text-fg-muted">
                  Summarized {age(now - summary.created_at_ms)} · {summary.model}
                  {summary.truncated && ' · Part of this page was left out because it is too long.'}
                </p>
              </>
            ) : (
              working && <p className="text-fg-muted">Reading this page…</p>
            )}
          </FramedCard>
        </div>
      )}
    </>
  );
}
