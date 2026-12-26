// Settings › Runner has one root per runner (design §6.7): each runner group
// gets its own nested pages at /runner/{key}/{page}, keyed by the group ID.
import { createContext, useContext, useState, type ComponentProps } from 'react';
import { useQueries } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  useRunnerQuery,
  useRunnerStatus,
  runnerQueryOptions,
  type Items,
  type RunnerStatus,
} from './api';
import type { ProjectView } from '../../api/hooks';
import { runnerDisplayName } from './presentation';

type Group = RunnerStatus['groups'][number];
type RunnerRow = RunnerStatus['runners'][number];

export interface RunnerRoot {
  /** The runner group ID: a stable URL key. */
  key: string;
  kind: 'native' | 'anthropic';
  /** `runnerDisplayName`, plus the group name when two runners share a kind. */
  title: string;
  group: Group;
  runners: RunnerRow[];
}

/**
 * One root per runner group, native runners first. The Anthropic runner's
 * platform comes from its providers (`runnerDisplayName`): "Anthropic" until
 * they say which.
 */
export function runnerRoots(status: RunnerStatus, providerTypes?: readonly string[]) {
  const groups = [...status.groups].sort(
    (a, b) => Number(a.kind === 'anthropic') - Number(b.kind === 'anthropic'),
  );
  return groups.map((group): RunnerRoot => {
    const kind = group.kind === 'anthropic' ? 'anthropic' : 'native';
    const base = runnerDisplayName(group.kind, providerTypes);
    const sameKind = groups.filter(
      (other) => (other.kind === 'anthropic') === (kind === 'anthropic'),
    );
    return {
      key: group.id,
      kind,
      title: sameKind.length > 1 ? `${base} (${group.name})` : base,
      group,
      runners: status.runners.filter((runner) => runner.group_id === group.id),
    };
  });
}

export function useRunnerTitles(org?: string) {
  const { data: status } = useRunnerStatus(org);
  const providers = useRunnerQuery<Items<{ type: string }>>(status, '/providers');
  const roots = status
    ? runnerRoots(
        status,
        providers.data?.items.map(({ type }) => type),
      )
    : [];
  return new Map(roots.map((root) => [root.key, root.title]));
}

interface RootContext {
  root: RunnerRoot;
  roots: RunnerRoot[];
  project?: ProjectView;
  admin?: boolean;
}
export const RunnerRootContext = createContext<RootContext | undefined>(undefined);

/**
 * Rewrites a runner path (`/runner/{page}…`) into the current runner's root.
 * Outside a root (component tests, other pages) the path is unchanged; the
 * old routes redirect to the first runner.
 */
export function runnerHref(key: string | undefined, path: string) {
  if (!key || !path.startsWith('/runner')) return path;
  const rest = path.slice('/runner'.length);
  if (rest && !/^[/?#]/.test(rest)) return path;
  return `/runner/${encodeURIComponent(key)}${rest.startsWith('/') ? rest : `/overview${rest}`}`;
}

export function useRunnerRoot() {
  const context = useContext(RunnerRootContext);
  const roots = context?.roots ?? [];
  const root = context?.root;
  return {
    root,
    roots,
    project: context?.project,
    admin: Boolean(context?.admin),
    /** Several runners: pages show only the current runner's items. */
    scoped: Boolean(root && roots.length > 1),
    href: (path: string) => runnerHref(root?.key, path),
    others: roots.filter((item) => item.key !== root?.key),
  };
}

/** Only organization admins can switch between project and all-projects lists. */
export function useProjectTableScope(initialAll = false) {
  const { project, admin } = useRunnerRoot();
  const [allProjects, setAllProjects] = useState(initialAll);
  const all = admin && allProjects;

  const buttonClass =
    'min-w-0 truncate rounded-md px-3 h-full text-sm text-fg-muted hover:bg-hover aria-pressed:bg-accent-subtle aria-pressed:text-accent-strong aria-pressed:font-medium';
  return {
    all,
    showAll: () => setAllProjects(true),
    project: all ? undefined : project,
    filter:
      project &&
      (admin ? (
        <div
          role="group"
          aria-label="Project scope"
          className="inline-flex h-11 sm:h-[34px] min-w-0 max-w-full rounded-md bg-surface shadow-card border border-edge"
        >
          <button
            type="button"
            title={project.title}
            className={buttonClass}
            aria-pressed={!all}
            onClick={() => setAllProjects(false)}
          >
            {project.title}
          </button>
          <button
            type="button"
            className={buttonClass + ' shrink-0'}
            aria-pressed={all}
            onClick={() => setAllProjects(true)}
          >
            All projects
          </button>
        </div>
      ) : (
        <span className="min-w-0 truncate text-sm text-fg-muted" title={project.title}>
          {project.title}
        </span>
      )),
  };
}

/** A link to a runner page inside the current runner's root. */
export function RunnerLink({
  to,
  search,
  hash,
  ...props
}: Omit<ComponentProps<'a'>, 'href'> & {
  to: string;
  search?: Record<string, string | undefined>;
  hash?: string;
}) {
  const { href, project } = useRunnerRoot();
  // Root paths are concrete (no `$` params), so the typed route union is bypassed.
  return (
    <Link
      {...props}
      to={href(to) as '/'}
      search={{ project: project?.slug, ...search } as never}
      hash={hash}
    />
  );
}

export function useRunnerNavigate() {
  const navigate = useNavigate();
  const { href, project } = useRunnerRoot();
  return (
    path: string,
    options: { search?: Record<string, string | undefined>; replace?: boolean; hash?: string } = {},
  ) =>
    navigate({
      to: href(path) as '/',
      ...options,
      search: { project: project?.slug, ...options.search } as never,
    });
}

/**
 * Whether a credential's group binding reaches a runner. "All groups" covers
 * native runners only: the vault never releases it to an Anthropic group.
 */
export function credentialReaches(groups: unknown, root: RunnerRoot) {
  if (Array.isArray(groups)) return groups.includes(root.key);
  return groups === 'all' && root.kind === 'native';
}

/** A connection reaches a runner when its credential does (none: every runner). */
export function connectionReaches(
  connection: { credential_id?: string | null },
  credentials: readonly { id: string; groups?: unknown }[] | undefined,
  root: RunnerRoot,
) {
  if (!connection.credential_id) return true;
  const credential = credentials?.find(({ id }) => id === connection.credential_id);
  // Unknown until credentials load: show it rather than hide it.
  return !credential || credentialReaches(credential.groups, root);
}

/**
 * New credentials name the runner's group: with several runners, or on an
 * Anthropic runner, which "all groups" never reaches.
 */
export function bindsToGroup(root: RunnerRoot | undefined, scoped: boolean) {
  return Boolean(root && (scoped || root.kind === 'anthropic'));
}

/** "Shared with <other runner>" for an item that also serves other runners. */
export function SharedWith({ with: roots }: { with: RunnerRoot[] }) {
  if (!roots.length) return null;
  return (
    <span className="text-xs wrap-anywhere text-fg-muted">
      Shared with {roots.map(({ title }) => title).join(' and ')}
    </span>
  );
}

/**
 * Where an item shows: under each runner it reaches. With several runners, one
 * that reaches none shows under the first runner, marked unused, so an admin
 * can fix or delete it.
 */
export function placement(
  reaches: (root: RunnerRoot) => boolean,
  root: RunnerRoot | undefined,
  roots: readonly RunnerRoot[],
) {
  const reached = roots.filter(reaches);
  const scoped = Boolean(root && roots.length > 1);
  return {
    shown:
      !scoped ||
      reached.some(({ key }) => key === root!.key) ||
      (!reached.length && roots[0]?.key === root!.key),
    unused: Boolean(root) && roots.length > 0 && !reached.length,
    shared: scoped ? reached.filter(({ key }) => key !== root!.key) : [],
  };
}

/** Whether a proposal shows under a runner based on its group. */
export function proposalShown(
  group: string | null | undefined,
  root: RunnerRoot | undefined,
  roots: readonly RunnerRoot[],
) {
  return group === undefined || placement(({ key }) => key === group, root, roots).shown;
}

export function UnusedBadge({ unused }: { unused: boolean }) {
  if (!unused) return null;
  return (
    <span className="inline-flex w-fit items-center rounded-full border border-warn px-2 py-0.5 text-xs font-medium text-fg">
      Not used by any runner
    </span>
  );
}

/** Online: the installation reports in and one of the runner's runners is ready. */
export function rootOnline(status: RunnerStatus, root: RunnerRoot) {
  return (
    status.status === 'online' &&
    root.runners.some((runner) => runner.status === 'ready' || runner.status === 'online')
  );
}

export interface ProposalSummary {
  kind: string;
  status: string;
  target_id?: string | null;
  diff: Record<string, unknown>;
}

/**
 * The runner group of each agent proposal: a new agent names its group;
 * a change to an agent takes the agent's group, looked up only when needed.
 */
export function useProposalGroups(
  status: RunnerStatus | undefined,
  proposals: readonly ProposalSummary[] | undefined,
) {
  const lookups = (proposals ?? []).filter(
    (item) =>
      item.kind === 'agent.change' && typeof item.diff.group_id !== 'string' && item.target_id,
  );
  const projects = [
    ...new Set(
      lookups.flatMap(({ diff }) => (typeof diff.project_id === 'string' ? [diff.project_id] : [])),
    ),
  ];
  const agents = useQueries({
    queries: projects.map((project) =>
      runnerQueryOptions<Items<{ id: string; group_id: string }>>(
        status,
        `/projects/${project}/agents`,
      ),
    ),
  });
  const groups = new Map(
    agents.flatMap((result) =>
      (result.data?.items ?? []).map((agent) => [agent.id, agent.group_id] as const),
    ),
  );
  // undefined: not an agent proposal (org-wide). null: an agent proposal whose
  // group isn't known (still loading, or the agent is gone).
  return (item: ProposalSummary): string | null | undefined => {
    if (item.kind === 'group.projects') return item.target_id ?? null;
    if (item.kind !== 'agent.change') return undefined;
    if (typeof item.diff.group_id === 'string') return item.diff.group_id;
    return (item.target_id && groups.get(item.target_id)) || null;
  };
}
