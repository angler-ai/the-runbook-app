// The side nav's runners: one entry per configured runner (a runner group
// with a runner joined), with its status and what needs a look.
import { Link, useNavigate } from '@tanstack/react-router';
import { ChevronDown, ExternalLink, Server } from 'lucide-react';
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
  type RunnerRoot,
} from './roots';

import { useMe } from '../../api/hooks';
import { canReadAnalytics } from '../analytics/api';
import { runnerPageLabels, sectionsFor } from './navigation';

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const badgeClasses =
  'shrink-0 whitespace-nowrap rounded-full border border-border bg-surface-raised px-1.5 font-mono text-2xs text-fg-muted tabular-nums';

export function RunnerSideNav({
  status,
  pathname,
  compact = false,
  project,
}: {
  status: RunnerStatus | undefined;
  pathname: string;
  compact?: boolean;
  project?: string;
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
              search={{ project }}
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
                    <span className="min-w-0 break-words">{root.title}</span>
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

export function RunnerModeNav({
  status,
  roots,
  root,
  project,
  back,
}: {
  status: RunnerStatus;
  roots: RunnerRoot[];
  root: RunnerRoot;
  project?: string;
  back: string;
}) {
  const navigate = useNavigate();
  const online = rootOnline(status, root);
  return (
    <div role="group" aria-label={root.title} className="grid gap-2 py-3">
      <Link
        to={back as '/'}
        className="rounded-md px-2 py-1.5 text-sm text-fg-muted hover:bg-hover hover:text-fg"
      >
        ← Back to workspace
      </Link>
      <div className="relative flex items-center gap-2 rounded-md border border-border bg-surface p-2 text-sm font-medium focus-within:outline-2 focus-within:outline-focus">
        <span
          role="img"
          aria-label={online ? 'Online' : 'Offline'}
          className={cn(
            'size-2 shrink-0 rounded-full',
            online ? 'bg-status-succeeded-fg' : 'border border-fg-muted',
          )}
        />
        <span className="min-w-0 flex-1 break-words" aria-hidden="true">
          {root.title}
        </span>
        <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
        <select
          aria-label="Switch runner"
          className="absolute inset-0 w-full cursor-pointer opacity-0"
          value={root.key}
          onChange={(event) =>
            void navigate({
              to: '/runner/$runner/overview',
              params: { runner: event.target.value },
              search: { project },
            })
          }
        >
          {roots.map((item) => (
            <option key={item.key} value={item.key}>
              {item.title}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

export function RunnerPageLinks({
  root,
  page,
  project,
}: {
  root: RunnerRoot;
  page: string;
  project?: string;
}) {
  const costs = canReadAnalytics(useMe().data);
  return (
    <nav aria-label="Runner pages" className="mb-3 grid gap-2">
      {sectionsFor(root.kind, costs).map(([section, ids]) => (
        <div role="group" aria-label={section} key={section} className="grid gap-0.5">
          <SidebarSectionLabel>{section}</SidebarSectionLabel>
          {ids.map((id) => (
            <Link
              key={id}
              to={`/runner/$runner/${id}`}
              params={{ runner: root.key }}
              search={{ project }}
              aria-current={id === page ? 'page' : undefined}
              className={cn(
                navRowClasses,
                id === page
                  ? 'bg-accent-subtle font-medium text-accent'
                  : 'text-fg-muted hover:bg-sidebar-hover hover:text-fg',
              )}
            >
              {runnerPageLabels[id]}
            </Link>
          ))}
        </div>
      ))}
    </nav>
  );
}
