import { Navigate, useLocation, useMatch } from '@tanstack/react-router';
import { useMe } from '../../api/hooks';
import { PageHeader } from '../../ui/layout';
import { Proposals } from '../agents/Proposals';
import { useOrgContext } from '../context/OrgContext';
import { pickProject, useLastProject } from '../context/currentProject';
import { runnerError, useRunnerQuery, useRunnerStatus, type Items } from './api';
import { Audit } from './Audit';
import { Models } from './Models';
import { PolicyPage } from './Policy';
import { ConnectionPage, Connections } from './Connections';
import { Credentials } from './Credentials';
import { Overview } from './Overview';
import { AgentsSection } from './OrgAgents';
import { canReadAnalytics } from '../analytics/api';
import { Costs } from './Costs';
import { Budgets } from './Budgets';
import { EnvironmentPage, Environments } from './Environments';
import { Vaults } from './Vaults';
import { SetupCard } from './presentation';
import { Problem, textLink } from './runnerForms';
import { RunnerLink, RunnerRootContext, runnerRoots } from './roots';

const pages = [
  ['overview', 'Overview', 'Runner health, workload and setup.'],
  ['connections', 'Connections', 'Manage external systems and the tools agents can use.'],
  ['models', 'Models', 'Manage providers, model prices and profiles.'],
  ['environments', 'Environments', 'Configure the sandboxes in which your agents work.'],
  ['costs', 'Costs', 'Track spend by date and runbook across projects.'],
  ['budgets', 'Budgets', 'Track spend, concurrency and blocked work across every budget.'],
  ['policy', 'Policy', 'Set organization limits and agent defaults.'],
  ['agents', 'Agents', 'Create and manage the agents in each project.'],
  ['credentials', 'Credentials', 'Manage the credentials your runner uses to sign in.'],
  ['audit', 'Audit', 'Review changes to runner configuration and access.'],
  ['proposals', 'Proposals', 'Review changes proposed by agents.'],
  ['vaults', 'Vaults', 'Manage the Anthropic vaults that hold credentials for each project.'],
] as const;
export function RunnerSettingsPage() {
  const me = useMe();
  const { projects, isLoading: projectsLoading } = useOrgContext();
  const org = me.data?.org.id;
  const remembered = useLastProject(org);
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
  const current = pickProject({
    projects,
    route: agentProject ?? project,
    execution: undefined,
    remembered,
  });
  const search = { ...match.search, project: current?.slug };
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
  if (page === 'costs' && !canReadAnalytics(me.data))
    return <Problem>You do not have access to runner costs.</Problem>;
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
  if (projectsLoading) return <p role="status">Loading workspace projects…</p>;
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
        search={search as never}
        hash={hash}
        replace
      />
    );
  }
  if (!root) return <Problem>No runner group is registered for this installation.</Problem>;
  if (current && (project !== current.slug || (agentProject && !agentId))) {
    return (
      <Navigate
        to={
          (agentProject && !agentId
            ? `/runner/${encodeURIComponent(root.key)}/agents`
            : pathname) as '/'
        }
        search={search as never}
        hash={hash}
        replace
      />
    );
  }
  const title = pageTitle;
  const content = () => {
    // Cost history comes from the core even when the runner is offline.
    if (page === 'costs') return <Costs org={org} group={root.key} />;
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
            // Every runner URL carries the workspace project. Only a guided
            // setup link should narrow the checklist to that project.
            setupProject={agent || setupConnection ? current?.slug : undefined}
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
            project={current?.slug}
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
    <RunnerRootContext.Provider value={{ root, roots, project: current, admin }}>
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
        {['models', 'environments', 'policy'].includes(page) && (
          <p className="mb-4 text-sm text-fg-muted">
            Organization-wide settings apply to all projects.
          </p>
        )}
        <div className="min-w-0">
          {environment && (
            <RunnerLink
              to="/runner/environments"
              className={textLink + ' mb-4 inline-block text-sm'}
            >
              All environments
            </RunnerLink>
          )}
          {status.status === 'offline' &&
            page !== 'costs' &&
            page !== 'overview' &&
            page !== 'agents' && (
              <p role="status" className="rounded-md border border-border bg-surface p-3 text-warn">
                Runner offline. {title} details are unavailable until it reconnects.{' '}
                <RunnerLink className={textLink} to="/runner/overview" hash="runner-heartbeat">
                  View last heartbeat
                </RunnerLink>
              </p>
            )}
          {status.status === 'online' &&
            !editable &&
            page !== 'costs' &&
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
    </RunnerRootContext.Provider>
  );
}
