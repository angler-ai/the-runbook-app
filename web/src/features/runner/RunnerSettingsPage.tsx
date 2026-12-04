import { Link, Navigate, useLocation, useMatch, useNavigate } from '@tanstack/react-router';
import { useMe } from '../../api/hooks';
import { PageHeader } from '../../ui/layout';
import { Proposals } from '../agents/Proposals';
import { useOrgContext } from '../context/OrgContext';
import { runnerError, useRunnerQuery, useRunnerStatus, type Items } from './api';
import { Audit } from './Audit';
import { Models } from './Models';
import { PolicyPage } from './Policy';
import { ConnectionPage, Connections } from './Connections';
import { Credentials } from './Credentials';
import { Overview } from './Overview';
import { AgentsSection } from './OrgAgents';
import { Budgets } from './Budgets';
import { EnvironmentPage, Environments } from './Environments';
import { Vaults } from './Vaults';
import { SetupCard } from './presentation';
import { Problem, selectClasses, textLink } from './runnerForms';
import { RunnerLink, RunnerRootContext, runnerRoots, type RunnerRoot } from './roots';

const pages = [
  ['overview', 'Overview', 'Runner health, workload and setup.'],
  ['connections', 'Connections', 'Manage external systems and the tools agents can use.'],
  ['models', 'Models', 'Manage providers, model prices and profiles.'],
  ['environments', 'Environments', 'Configure the sandboxes in which your agents work.'],
  ['budgets', 'Budgets', 'Track spend, concurrency and blocked work across every budget.'],
  ['policy', 'Policy', 'Set organization limits and agent defaults.'],
  ['agents', 'Agents', 'Create and manage the agents in each project.'],
  ['credentials', 'Credentials', 'Manage the credentials your runner uses to sign in.'],
  ['audit', 'Audit', 'Review changes to runner configuration and access.'],
  ['proposals', 'Proposals', 'Review changes proposed by agents.'],
  ['vaults', 'Vaults', 'Manage the Anthropic vaults that hold credentials for each project.'],
] as const;
type Page = (typeof pages)[number][0];

function sectionsFor(kind: RunnerRoot['kind']) {
  return [
    ['Monitoring', ['overview', 'budgets', 'audit']],
    ['Agents', ['agents', 'proposals']],
    [
      'Integrations',
      kind === 'anthropic'
        ? ['connections', 'credentials', 'vaults']
        : ['connections', 'credentials'],
    ],
    ['Configuration', ['models', 'environments', 'policy']],
  ] as const satisfies readonly (readonly [string, readonly Page[]])[];
}

function labelFor(id: string) {
  return pages.find(([page]) => page === id)?.[1];
}

/** The current runner's pages and an overview link for each other runner. */
function RunnerNav({ roots, current, page }: { roots: RunnerRoot[]; current: string; page: Page }) {
  return (
    <nav aria-label="Runner pages" className="hidden w-52 shrink-0 sm:block">
      <div className="grid gap-5">
        {roots.map((root) =>
          root.key !== current ? (
            <Link
              key={root.key}
              to="/runner/$runner/overview"
              params={{ runner: root.key }}
              className="rounded-md px-2 py-1.5 text-sm font-medium text-fg-muted hover:bg-surface-raised hover:text-fg"
            >
              {root.title}
            </Link>
          ) : (
            <div role="group" aria-label={root.title} key={root.key} className="grid gap-4">
              <p aria-hidden="true" className="px-2 text-sm font-semibold text-fg">
                {root.title}
              </p>
              {sectionsFor(root.kind).map(([section, ids]) => (
                <div role="group" aria-label={section} key={section} className="grid gap-0.5">
                  <p
                    aria-hidden="true"
                    className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-fg-muted"
                  >
                    {section}
                  </p>
                  {ids.map((id) => {
                    const active = id === page;
                    return (
                      <Link
                        key={id}
                        to={`/runner/$runner/${id}`}
                        params={{ runner: root.key }}
                        aria-current={active ? 'page' : undefined}
                        className={`rounded-md px-2 py-1.5 text-sm font-medium ${active ? 'bg-accent-subtle text-accent' : 'text-fg hover:bg-surface-raised'}`}
                      >
                        {labelFor(id)}
                      </Link>
                    );
                  })}
                </div>
              ))}
            </div>
          ),
        )}
      </div>
    </nav>
  );
}

export function RunnerSettingsPage() {
  const navigate = useNavigate();
  const me = useMe();
  const { projects, isLoading: projectsLoading } = useOrgContext();
  const org = me.data?.org.id;
  const query = useRunnerStatus(org);
  const status = query.data;
  // The match, not the location: while a lazy route loads, the location is
  // already the next one but this page still renders the current match.
  const match = useMatch({ strict: false });
  const hash = useLocation({ select: (location) => location.hash });
  const pathname = match.pathname;
  const {
    runner,
    environment,
    connection,
    project: agentProject,
    agent: agentId,
  } = match.params as {
    runner?: string;
    environment?: string;
    connection?: string;
    project?: string;
    agent?: string;
  };
  const {
    tab,
    project,
    agent,
    connection: setupConnection,
  } = match.search as {
    tab?: string;
    project?: string;
    agent?: string;
    connection?: string;
  };
  const providers = useRunnerQuery<Items<{ type: string }>>(status, '/providers');
  const segment = pathname.split('/')[runner ? 3 : 2];
  const [page, pageTitle, description] = pages.find(([id]) => id === segment) ?? pages[0];
  const admin = me.data?.org.role === 'admin' || me.data?.org.role === 'owner';
  const readable = me.data?.credential.scopes?.includes('runner:read');
  const editable = Boolean(
    admin && me.data?.credential.scopes?.includes('runner:admin') && status?.status === 'online',
  );
  const projectWrite = Boolean(
    me.data?.credential.actor_kind === 'human' &&
    me.data.credential.scopes?.includes('runner:admin') &&
    status?.status === 'online',
  );
  if (me.isPending || (readable && query.isPending)) return <p role="status">Loading runner…</p>;
  if (!readable || !org) return <Problem>You do not have access to the runner.</Problem>;
  if (query.error)
    return (
      <Problem>
        {runnerError(query.error)}{' '}
        <button type="button" className={textLink} onClick={() => void query.refetch()}>
          Retry runner status
        </button>
      </Problem>
    );
  if (!status?.install_id || status.status === 'none') return <SetupCard admin={admin} />;
  const roots = runnerRoots(
    status,
    providers.data?.items.map(({ type }) => type),
  );
  const root = roots.find(({ key }) => key === runner);
  if (!root && roots[0]) {
    // `/runner`, the pre-root addresses and an unknown runner key open the
    // same page under the first runner.
    const rest = runner
      ? pathname.split('/').slice(3).join('/')
      : pathname.slice('/runner/'.length);
    return (
      <Navigate
        to={`/runner/${encodeURIComponent(roots[0].key)}/${rest || 'overview'}` as '/'}
        search={match.search as never}
        hash={hash}
        replace
      />
    );
  }
  if (!root) return <Problem>No runner group is registered for this installation.</Problem>;
  const scoped = roots.length > 1;
  const title = pageTitle;
  const content = () => {
    // Agents show cached details while the runner is offline.
    if (status.status !== 'online' && page !== 'overview' && page !== 'agents') return null;
    switch (page) {
      case 'overview':
        return (
          <Overview
            status={status}
            org={org}
            projects={projects}
            projectsLoading={projectsLoading}
            editable={editable}
            setupProject={project}
            setupAgent={agent}
            setupConnection={setupConnection}
          />
        );
      case 'models':
        return <Models status={status} org={org} editable={editable} projects={projects} />;
      case 'connections':
        return connection ? (
          <ConnectionPage
            id={connection}
            tab={tab}
            status={status}
            org={org}
            editable={editable}
            projects={projects}
          />
        ) : (
          <Connections status={status} org={org} editable={editable} projects={projects} />
        );
      case 'credentials':
        return (
          <Credentials
            status={status}
            org={org}
            editable={editable}
            projectWrite={projectWrite}
            projects={projects}
          />
        );
      case 'environments':
        return environment ? (
          <EnvironmentPage id={environment} status={status} editable={editable} org={org} />
        ) : (
          <Environments status={status} editable={editable} owner={me.data?.org.role === 'owner'} />
        );
      case 'budgets':
        return <Budgets status={status} projects={projects} />;
      case 'policy':
        return <PolicyPage status={status} editable={editable} projects={projects} />;
      case 'agents':
        return (
          <AgentsSection
            status={status}
            projects={projects}
            project={agentProject}
            agent={agentId}
          />
        );
      case 'audit':
        return <Audit status={status} />;
      case 'proposals':
        return (
          <Proposals
            status={status}
            canDecide={editable && me.data?.credential.actor_kind === 'human'}
            canReviewProjectCredentials={projectWrite}
          />
        );
      case 'vaults':
        return root.kind === 'anthropic' ? (
          <Vaults
            status={status}
            editable={editable}
            owner={me.data?.org.role === 'owner'}
            projects={projects}
          />
        ) : (
          <Problem>Vaults are available on the Anthropic runner.</Problem>
        );
      default:
        return null;
    }
  };
  return (
    <RunnerRootContext.Provider value={{ root, roots }}>
      <div className="min-w-0">
        <PageHeader
          eyebrow={root.title}
          title={
            environment === 'new'
              ? 'New environment'
              : environment
                ? 'Environment settings'
                : connection === 'new'
                  ? 'Connect a system'
                  : connection
                    ? 'Connection details'
                    : title
          }
          description={description}
        />
        <label className="mb-4 grid gap-1 text-xs font-medium text-fg-muted sm:hidden">
          Runner page
          <select
            className={selectClasses}
            value={`${root.key}/${page}`}
            onChange={(event) => {
              const [key, choice] = event.target.value.split('/');
              void navigate({
                to: `/runner/${encodeURIComponent(key!)}/${choice}` as '/',
              });
            }}
          >
            {roots.flatMap((item) =>
              sectionsFor(item.kind).map(([section, ids]) => (
                <optgroup
                  label={scoped ? `${item.title}: ${section}` : section}
                  key={`${item.key}/${section}`}
                >
                  {ids.map((id) => (
                    <option key={id} value={`${item.key}/${id}`}>
                      {labelFor(id)}
                    </option>
                  ))}
                </optgroup>
              )),
            )}
          </select>
        </label>
        <div className="flex min-w-0 gap-6">
          <RunnerNav roots={roots} current={root.key} page={page} />
          <div className="min-w-0 flex-1">
            {environment && (
              <RunnerLink
                to="/runner/environments"
                className={textLink + ' mb-4 inline-block text-sm'}
              >
                All environments
              </RunnerLink>
            )}
            {status.status === 'offline' && page !== 'overview' && page !== 'agents' && (
              <p role="status" className="rounded-md border border-border bg-surface p-3 text-warn">
                Runner offline. {title} details are unavailable until it reconnects.{' '}
                <RunnerLink className={textLink} to="/runner/overview" hash="runner-heartbeat">
                  View last heartbeat
                </RunnerLink>
              </p>
            )}
            {status.status === 'online' &&
              !editable &&
              page !== 'agents' &&
              !(
                projectWrite &&
                (page === 'proposals' || (page === 'credentials' && root.kind === 'anthropic'))
              ) && (
                <p
                  className="mb-4 rounded-md border border-border bg-surface p-3 text-sm text-fg-muted"
                  role="status"
                >
                  View only. A runner administrator can change access.
                </p>
              )}
            {content()}
          </div>
        </div>
      </div>
    </RunnerRootContext.Provider>
  );
}
