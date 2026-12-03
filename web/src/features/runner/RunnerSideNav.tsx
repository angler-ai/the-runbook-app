// The side nav's runners: one entry per configured runner (a runner group
// with a runner joined), with its status and what needs a look.
import { Link } from '@tanstack/react-router';
import { ExternalLink, Server } from 'lucide-react';
import { cn } from '../../ui/primitives/cn';
import { navRowClasses, SidebarSectionLabel } from '../../ui/layout';
import { useRunnerQuery, type Items, type RunnerStatus } from './api';
import { docs } from './presentation';
import {
  proposalShown,
  rootOnline,
  runnerRoots,
  useProposalGroups,
  type ProposalSummary,
} from './roots';

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const badgeClasses =
  'shrink-0 whitespace-nowrap rounded-full border border-border bg-surface-raised px-1.5 font-mono text-2xs text-fg-muted tabular-nums';

export function RunnerSideNav({
  status,
  pathname,
  compact = false,
}: {
  status: RunnerStatus | undefined;
  pathname: string;
  compact?: boolean;
}) {
  const providers = useRunnerQuery<Items<{ type: string }>>(status, '/providers');
  const proposals = useRunnerQuery<Items<ProposalSummary>>(status, '/proposals');
  const open = proposals.data?.items.filter((item) => item.status === 'open');
  const groupOf = useProposalGroups(status, open);
  // Nothing until the status loads: a loading or failed status isn't "no runner".
  if (!status) return null;
  const allRoots =
    status.install_id && status.status !== 'none'
      ? runnerRoots(
          status,
          providers.data?.items.map(({ type }) => type),
        )
      : [];
  const roots = allRoots.filter((root) => root.runners.length > 0);
  if (!roots.length) {
    if (compact) return null;
    return (
      <a
        className="mt-5 inline-flex items-center gap-1 px-2.5 text-xs text-fg-muted underline-offset-4 hover:text-fg hover:underline"
        href={`${docs}/setup/`}
        target="_blank"
        rel="noreferrer"
      >
        Set up a runner
        <ExternalLink className="size-3" aria-hidden />
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    );
  }
  return (
    <>
      {!compact && <SidebarSectionLabel className="mt-5">Runners</SidebarSectionLabel>}
      <nav
        aria-label="Runners"
        className={cn('flex flex-col gap-0.5', compact && 'mt-2 items-center gap-1')}
      >
        {roots.map((root) => {
          const online = rootOnline(status, root);
          const running = root.runners.reduce((total, runner) => total + runner.running, 0);
          // The same proposals as this runner's Proposals page: its agents' and org-wide ones.
          const pending =
            open?.filter((item) => proposalShown(groupOf(item), root, allRoots)).length ?? 0;
          const pendingLabel = plural(pending, 'pending proposal', 'pending proposals');
          const active = pathname.startsWith(`/runner/${root.key}`);
          // Filled for online, a ring for offline: the state is never color alone.
          const dot = (
            <span
              role="img"
              aria-label={online ? 'Online' : 'Offline'}
              className={cn(
                'block size-2 shrink-0 rounded-full',
                online ? 'bg-status-succeeded-fg' : 'border border-fg-muted',
              )}
            />
          );
          return (
            <Link
              key={root.key}
              to="/runner/$runner/overview"
              params={{ runner: root.key }}
              title={compact ? root.title : undefined}
              aria-current={active ? 'page' : undefined}
              className={cn(
                compact
                  ? 'relative flex size-9 items-center justify-center rounded-[5px]'
                  : navRowClasses + ' h-auto min-h-9 py-1.5',
                active
                  ? 'bg-accent-subtle font-medium text-accent'
                  : 'text-fg-muted hover:bg-sidebar-hover hover:text-fg',
              )}
            >
              {compact ? (
                <>
                  <Server className="size-[18px]" aria-hidden="true" />
                  <span className="sr-only">{root.title}, </span>
                  <span className="absolute right-1 bottom-1">{dot}</span>
                  {running > 0 && <span className="sr-only">, {running} running</span>}
                  {pending > 0 && <span className="sr-only">, {pendingLabel}</span>}
                </>
              ) : (
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex items-center gap-2">
                    {dot}
                    <span className="truncate">{root.title}</span>
                  </span>
                  {(running > 0 || pending > 0) && (
                    <span className="ml-4 flex flex-wrap gap-1">
                      {running > 0 && <span className={badgeClasses}>{running} running</span>}
                      {pending > 0 && (
                        <span className={badgeClasses}>
                          <span aria-hidden="true">{plural(pending, 'proposal', 'proposals')}</span>
                          <span className="sr-only">{pendingLabel}</span>
                        </span>
                      )}
                    </span>
                  )}
                </span>
              )}
            </Link>
          );
        })}
      </nav>
    </>
  );
}
