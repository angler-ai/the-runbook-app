// The side nav's runners: one entry per configured runner (a runner group
// with a runner joined), with its status and what needs a look.
import { Link, useNavigate } from '@tanstack/react-router';
import {
  Activity,
  Bot,
  GitPullRequest,
  ChartColumn,
  ScrollText,
  Plug,
  KeyRound,
  Vault,
  Cpu,
  Box,
  Wallet,
  SlidersHorizontal,
  ChevronDown,
  ExternalLink,
  Server,
} from 'lucide-react';
import { cn } from '../../ui/primitives/cn';
import { compactClasses, navRowClasses, SidebarSectionLabel } from '../../ui/layout';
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
  'shrink-0 whitespace-nowrap rounded-full border border-border bg-surface-raised px-1.5 text-2xs text-fg-muted tabular-nums';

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
    return (
      <a
        title={compact ? 'Set up a runner' : undefined}
        className={cn(
          'mt-4 text-fg hover:bg-sidebar-hover',
          compact ? compactClasses : navRowClasses,
        )}
        href={`${docs}/setup/`}
        target="_blank"
        rel="noreferrer"
      >
        <ExternalLink className="size-4" aria-hidden />
        <span className={compact ? 'sr-only' : undefined}>Set up a runner</span>
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    );
  }
  return (
    <>
      {!compact && <SidebarSectionLabel>Runners</SidebarSectionLabel>}
      <nav
        aria-label="Runners"
        className={cn('flex flex-col gap-px', compact && 'mt-2 items-center gap-1')}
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
              title={root.title}
              aria-current={active ? 'page' : undefined}
              className={cn(
                compact ? compactClasses : navRowClasses + ' py-1',
                active
                  ? 'bg-accent-subtle font-medium text-accent-strong'
                  : 'text-fg hover:bg-sidebar-hover',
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
                  <span className="flex items-center gap-2.5">
                    <span className="relative shrink-0">
                      <Server className="size-4 text-fg-muted" aria-hidden />
                      <span className="absolute -right-0.5 -bottom-0.5 rounded-full ring-2 ring-sidebar">
                        {dot}
                      </span>
                    </span>
                    <span className="min-w-0 truncate">{root.title}</span>
                  </span>
                  {(running > 0 || pending > 0) && (
                    <span className="ml-[26px] flex flex-wrap gap-1">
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
    <div role="group" aria-label={root.title} className="grid gap-2">
      <Link
        to={back as '/'}
        className="flex min-h-11 items-center rounded-[7px] px-2 text-base text-fg-muted hover:bg-hover hover:text-fg sm:min-h-8"
      >
        ← Back to workspace
      </Link>
      <div
        title={root.title}
        className="relative flex h-11 min-w-0 items-center gap-2 rounded-md border border-edge shadow-card bg-surface px-3 text-base sm:h-[34px] font-medium focus-within:outline-2 focus-within:outline-focus"
      >
        <span
          role="img"
          aria-label={online ? 'Online' : 'Offline'}
          className={cn(
            'size-2 shrink-0 rounded-full',
            online ? 'bg-status-succeeded-fg' : 'border border-fg-muted',
          )}
        />
        <span className="min-w-0 flex-1 truncate" aria-hidden="true">
          {root.title}
        </span>
        <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
        <select
          title={root.title}
          aria-label="Switch runner"
          className="absolute inset-0 size-full cursor-pointer opacity-0"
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

const pageIcons = {
  overview: Activity,
  agents: Bot,
  proposals: GitPullRequest,
  costs: ChartColumn,
  audit: ScrollText,
  connections: Plug,
  credentials: KeyRound,
  vaults: Vault,
  models: Cpu,
  environments: Box,
  budgets: Wallet,
  policy: SlidersHorizontal,
};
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
    <nav aria-label="Runner pages" className="mb-3 grid">
      {sectionsFor(root.kind, costs).map(([section, ids]) => (
        <div role="group" aria-label={section} key={section} className="grid gap-px">
          <SidebarSectionLabel>{section}</SidebarSectionLabel>
          {ids.map((id) => {
            const Icon = pageIcons[id];
            return (
              <Link
                key={id}
                to={`/runner/$runner/${id}`}
                params={{ runner: root.key }}
                search={{ project }}
                aria-current={id === page ? 'page' : undefined}
                className={cn(
                  navRowClasses,
                  id === page
                    ? 'bg-accent-subtle font-medium text-accent-strong'
                    : 'text-fg hover:bg-sidebar-hover',
                )}
              >
                <Icon
                  aria-hidden
                  className={cn('size-4 shrink-0', id !== page && 'text-fg-muted')}
                />{' '}
                {runnerPageLabels[id]}
              </Link>
            );
          })}
        </div>
      ))}
    </nav>
  );
}
