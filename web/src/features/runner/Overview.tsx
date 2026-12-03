import {
  CheckCircle2,
  ChevronDown,
  Circle,
  Coins,
  Layers3,
  Server,
  TriangleAlert,
} from 'lucide-react';
import { StatusPill } from '../../ui/status/StatusPill';
import type { AgentToolCall, BudgetOverview, Connection, Share, ToolConnection } from './resources';
import type { Credential } from './Credentials';
import { useId, useState } from 'react';
import { useLocation, useNavigate } from '@tanstack/react-router';
import type { Agent } from '../agents/AgentConfiguration';
import type { ActivityData } from '../agents/AgentActivity';
import { providerKindLabel, sharedWith } from './resources';
import { selectClasses, textLink } from './runnerForms';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type Schemas } from '../../api/client';
import { Button } from '../../ui/primitives/button';
import { cn } from '../../ui/primitives/cn';
import { dollars } from '../execution/RunnerStep';
import {
  runnerError,
  runnerRequest,
  runnerStatusKey,
  useRunnerQuery,
  type Items,
  type Row,
  type RunnerStatus,
} from './api';
import {
  docs,
  panel,
  Rows,
  runnerDisplayName,
  sentenceCase,
  VaultIdentityFingerprint,
} from './presentation';
import {
  ALL_RUNNERS,
  proposalShown,
  useProposalGroups,
  useRunnerRoot,
  type ProposalSummary,
} from './roots';
import { ConsoleLinks } from './ClaudeConsole';

export function Checklist({
  pending = false,
  online,
  profiles,
  hasProject,
  project,
  hasAgent,
  hasTool,
  runId,
  connectionLink,
  projectControl,
}: {
  pending?: boolean;
  online: boolean;
  profiles?: readonly { verified_at?: string | null }[];
  hasProject: boolean;
  project?: string;
  hasAgent?: boolean;
  hasTool?: boolean;
  runId?: string;
  connectionLink?: string;
  projectControl?: React.ReactNode;
}) {
  const projectUrl = project ? `/p/${project}` : undefined;
  const { href } = useRunnerRoot();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  if (pending) return null;

  const items = [
    { done: online, label: 'Runner is online', href: `${docs}/setup/` },
    {
      done: profiles?.some(({ verified_at }) => Boolean(verified_at)),
      label: 'A model profile works',
      href: href('/runner/models'),
    },
    { done: hasProject, label: 'A project is allowed', href: '#runner-projects' },
    {
      done: hasAgent,
      label: 'A first agent exists',
      href: href(project ? `/runner/agents/${project}` : '/runner/agents'),
    },
    {
      done: hasTool,
      label: 'An agent can use a shared tool',
      href: connectionLink ?? href('/runner/connections'),
    },
    {
      done: Boolean(runId),
      label: 'A first step ran',
      href: runId
        ? `/x/${runId}`
        : projectUrl
          ? `${projectUrl}/runbooks`
          : `${docs}/agents/#target-an-agent`,
    },
  ];
  const next = items.find((item) => !item.done);
  const complete = !next;
  return (
    <section className={cn(panel, complete && !expanded && 'p-1')}>
      {complete && (
        <Button
          variant="ghost"
          size="sm"
          className="w-full justify-start text-fg"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded(!expanded)}
        >
          <CheckCircle2 className="text-success" aria-hidden />
          Setup complete
          <ChevronDown className={cn('ml-auto', expanded && 'rotate-180')} aria-hidden />
        </Button>
      )}
      <div id={detailsId} hidden={complete && !expanded}>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">Setup checklist</h2>
          <span className="font-mono text-xs text-fg-muted">
            {items.filter((item) => item.done).length} of {items.length} complete
          </span>
        </div>
        {projectControl}
        <ul className="grid divide-y divide-border text-sm">
          {[...items]
            .sort((a, b) => Number(b === next) - Number(a === next))
            .map(({ done, label, href }) => (
              <li
                key={label}
                className={`flex items-center gap-3 py-2 ${label === next?.label ? 'font-medium' : ''}`}
              >
                {done ? (
                  <CheckCircle2 className="size-4 text-success" aria-hidden />
                ) : (
                  <Circle className="size-4 text-fg-muted" aria-hidden />
                )}
                <span className="sr-only">{done ? 'Done' : 'To do'}</span>
                <a className="text-accent underline" href={href}>
                  {label}
                </a>
                {label === next?.label && <span className="text-xs text-fg-muted">Next</span>}
              </li>
            ))}
        </ul>
      </div>
    </section>
  );
}

export function Overview({
  status,
  org,
  projects,
  projectsLoading,
  editable,
  setupProject,
  setupAgent,
  setupConnection,
}: {
  status: RunnerStatus;
  org: string;
  projects: Schemas['ProjectView'][];
  projectsLoading: boolean;
  editable: boolean;
  setupProject?: string;
  setupAgent?: string;
  setupConnection?: string;
}) {
  const client = useQueryClient();
  const navigate = useNavigate();
  const { root, roots, scoped, href } = useRunnerRoot();
  // Several runners: this runner's own runners, group and spend.
  const runners = scoped && root ? root.runners : status.runners;
  const groupsShown = scoped && root ? [root.group] : status.groups;
  const hash = useLocation({ select: (location) => location.hash });
  const [diagnostics, setDiagnostics] = useState(hash === 'runner-heartbeat');
  const policy = useRunnerQuery<Row>(status, '/policy');
  const budgets = useRunnerQuery<BudgetOverview>(status, '/budgets');
  const credentials = useRunnerQuery<Items<Credential>>(status, '/credentials');
  const connections = useRunnerQuery<Items<Connection>>(status, '/mcp-servers');
  const daily = budgets.data?.items.find((item) => item.scope === 'org' && item.period === 'day');
  const running = runners.reduce((total, runner) => total + runner.running, 0);
  const queued = status.queued_steps;
  const warnings = [
    ...(credentials.data?.items.flatMap((item) =>
      item.status === 'reconnect_required' || item.oauth_status?.expiry_warning
        ? [
            {
              name: item.name,
              href: href('/runner/credentials'),
              reason: item.status === 'reconnect_required' ? 'Reconnect required' : 'Expires soon',
            },
          ]
        : [],
    ) ?? []),
    ...(connections.data?.items
      .filter((item) => item.drift)
      .map((item) => ({
        name: item.name,
        href: href(`/runner/connections/${item.id}?tab=tools`),
        reason: 'Tools changed since pin',
      })) ?? []),
  ];
  const groups = useRunnerQuery<
    Items<{
      group_id: string;
      sandbox?: { backend?: string; type?: string };
      idle_stops?: number;
      busy_ms?: number;
      idle_ms?: number;
    }>
  >(status, '/groups');
  const usage = useRunnerQuery<Items<{ kind: string; cost_usd: string; resource_id?: string }>>(
    status,
    scoped ? '/usage?level=group&period=day' : '/usage?level=org&period=day',
  );
  const usageRows = usage.data?.items.filter((item) => !scoped || item.resource_id === root?.key);
  const profiles = useRunnerQuery<Items<{ verified_at?: string | null; sharing?: Share }>>(
    status,
    '/profiles',
  );
  const providers = useRunnerQuery<Items<{ type: string; project_id?: string | null }>>(
    status,
    '/providers',
  );
  const providerTypes = providers.data?.items.map((provider) => provider.type);
  const runnerKind = (kind: string) => runnerDisplayName(kind, providerTypes);
  const allowedProjects = projects.filter(({ id }) =>
    status.groups.some((group) => group.projects.includes(id)),
  );
  const project = allowedProjects.find(({ id }) => id === setupProject) ?? allowedProjects[0];
  const agents = useRunnerQuery<Items<Agent>>(
    status,
    `/projects/${project?.id ?? '-'}/agents`,
    Boolean(project),
  );
  const shared =
    connections.data?.items.filter(
      (connection) =>
        project &&
        sharedWith(connection.sharing, project.id) &&
        (!setupConnection || connection.id === setupConnection),
    ) ?? [];
  const availableTools = useRunnerQuery<Items<ToolConnection>>(
    status,
    `/projects/${project?.id ?? '-'}/mcp-tools`,
    Boolean(project),
  );
  const hasTool = (agent: Agent) =>
    agent.config?.mcp?.some(({ server_id, tool }) =>
      shared.some(
        (connection) =>
          connection.id === server_id &&
          connection.pinned_snapshot_id &&
          availableTools.data?.items.some(
            (available) =>
              available.id === server_id && available.tools.some(({ name }) => name === tool),
          ) &&
          (!connection.credential_id ||
            (agent.config?.credentials?.some(
              (binding) =>
                binding.credential_id === connection.credential_id && binding.delivery === 'mcp',
            ) &&
              credentials.data?.items.some(
                (credential) =>
                  credential.id === connection.credential_id &&
                  credential.status === 'active' &&
                  project &&
                  sharedWith(credential.sharing, project.id),
              ))),
      ),
    );
  const projectAgents = agents.data?.items.filter(({ status }) => status !== 'archived') ?? [];
  const agent = setupAgent
    ? projectAgents.find(({ id }) => id === setupAgent)
    : (projectAgents.find(hasTool) ?? projectAgents[0]);
  const activity = useRunnerQuery<ActivityData>(
    status,
    `/projects/${project?.id ?? '-'}/agents/${agent?.id ?? '-'}/activity`,
    Boolean(project && agent),
  );
  const calls = useRunnerQuery<Items<AgentToolCall>>(
    status,
    `/projects/${project?.id ?? '-'}/agents/${agent?.id ?? '-'}/tool-calls`,
    Boolean(project && agent && setupConnection),
  );
  const runId = activity.data?.recent?.find(
    (step) =>
      step.status === 'succeeded' &&
      step.execution_id &&
      (!setupConnection ||
        calls.data?.items.some(
          (call) =>
            !call.error &&
            call.step_run_id === step.step_run_id &&
            call.server_id === setupConnection &&
            agent?.config?.mcp?.some(
              ({ server_id, tool }) => server_id === setupConnection && call.tool === tool,
            ),
        )),
  )?.execution_id;
  const proposals = useRunnerQuery<Items<ProposalSummary>>(status, '/proposals');
  const open = proposals.data?.items.filter((proposal) => proposal.status === 'open');
  const groupOf = useProposalGroups(status, open);
  const pending =
    open?.filter((proposal) => proposalShown(groupOf(proposal), root, roots)).length ?? 0;
  const assignment = useMutation({
    mutationFn: async ({ group, projectIds }: { group: string; projectIds: string[] }) => {
      const install = status.install_id;
      if (!editable || !install || status.status !== 'online') throw new Error('Runner is offline');
      const previous = status.groups.find(({ id }) => id === group)?.projects ?? [];
      const retained = previous.filter((id) => projectIds.includes(id));
      const saveCore = (ids: string[]) =>
        api.PUT('/v1/orgs/{org}/runner/groups/{g}/projects', {
          params: { path: { org, g: group } },
          body: { project_ids: ids },
        });
      // Remove access at the core before changing the runner. Add access at
      // the core only after the runner accepts the new allow-list.
      if (retained.length !== previous.length) await saveCore(retained);
      await runnerRequest(install, `/groups/${group}`, 'PATCH', { projects: projectIds });
      if (retained.length !== projectIds.length) await saveCore(projectIds);
    },
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: runnerStatusKey(org) }),
        client.invalidateQueries({ queryKey: ['runner-proxy', status.install_id, '/groups'] }),
      ]);
    },
  });
  const spent = (kind: string) =>
    (usageRows ?? [])
      .filter((item) => item.kind === kind)
      .reduce((total, item) => total + Number(item.cost_usd), 0);
  const compute = spent('compute');
  const model = spent('model');
  const backend = groups.data?.items.find(({ group_id }) => group_id === root?.key)?.sandbox;
  const installType = backend?.backend ?? backend?.type;
  const platforms =
    root?.kind === 'anthropic'
      ? [...new Set(providerTypes?.map(providerKindLabel))]
      : [installType === 'gke' ? 'GKE' : installType && sentenceCase(installType)];
  const totals = groups.data?.items;
  const sum = (key: 'busy_ms' | 'idle_ms' | 'idle_stops') =>
    totals?.some((group) => group[key] != null)
      ? totals.reduce((total, group) => total + (group[key] ?? 0), 0)
      : undefined;
  const busy = sum('busy_ms');
  const idle = sum('idle_ms');
  return (
    <div className="grid gap-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <section className={panel}>
          <h2 className="flex items-center gap-2 text-sm text-fg-muted">
            <Server className="size-4" aria-hidden /> Runner health
          </h2>
          <div className="mt-3">
            <StatusPill
              status={status.status === 'online' ? 'succeeded' : 'waiting'}
              label={status.status === 'online' ? 'Online' : 'Offline'}
            />
          </div>
          <p className="mt-2 text-xs text-fg-muted">
            {[status.version && `v${status.version}`, ...platforms].filter(Boolean).join(' · ') ||
              'Version unavailable'}
          </p>
        </section>
        <section className={panel}>
          <h2 className="flex items-center gap-2 text-sm text-fg-muted">
            <Coins className="size-4" aria-hidden /> Today’s spend
          </h2>
          <p className="mt-2 font-mono text-xl tabular-nums">
            {daily && !scoped ? dollars(daily.spend) : usage.data ? dollars(model + compute) : '—'}
          </p>
          <a href={href('/runner/budgets')} className={textLink + ' text-xs'}>
            {daily
              ? `of ${dollars(daily.cap)} daily cap`
              : policy.data?.org_cost_per_day_usd != null
                ? `of ${dollars(Number(policy.data.org_cost_per_day_usd))} daily cap`
                : 'View budgets'}
          </a>
          {scoped && (daily || policy.data?.org_cost_per_day_usd != null) && (
            <p className="text-xs text-fg-muted">{ALL_RUNNERS}</p>
          )}
        </section>
        <section className={panel}>
          <h2 className="flex items-center gap-2 text-sm text-fg-muted">
            <Layers3 className="size-4" aria-hidden /> Running steps
          </h2>
          <p className="mt-2 font-mono text-xl tabular-nums">{running}</p>
          <p className="text-xs text-fg-muted">
            {queued == null ? 'Queue count unavailable' : `${queued} queued`}
          </p>
        </section>
      </div>
      <Checklist
        key={root?.key}
        pending={
          projectsLoading ||
          [profiles, agents, connections, availableTools, credentials, activity, calls].some(
            (query) => query.isEnabled && query.isPending,
          )
        }
        online={status.status === 'online'}
        profiles={profiles.data?.items.filter(
          (profile) => !project || sharedWith(profile.sharing, project.id),
        )}
        hasProject={Boolean(project)}
        project={project?.slug}
        hasAgent={Boolean(agent)}
        hasTool={Boolean(agent && hasTool(agent))}
        runId={runId}
        connectionLink={
          setupConnection && project && agent
            ? href(
                `/runner/agents/${project.slug}/${agent.id}?tab=configuration&connection=${encodeURIComponent(setupConnection)}`,
              )
            : undefined
        }
        projectControl={
          allowedProjects.length > 1 && (
            <label className="mb-3 grid max-w-xs gap-1 text-sm">
              Setup project
              <select
                className={selectClasses}
                value={project?.id ?? ''}
                onChange={(event) => {
                  void navigate({
                    to: href('/runner/overview') as '/',
                    search: { project: event.target.value } as never,
                  });
                }}
              >
                {allowedProjects.map(({ id, title }) => (
                  <option key={id} value={id}>
                    {title}
                  </option>
                ))}
              </select>
            </label>
          )
        }
      />
      <section className="grid gap-3">
        <h2 className="font-semibold">Runners</h2>
        <Rows
          label="Runners"
          stackOnMobile
          columns={['Runner', 'Kind', 'Group', 'Status', 'Running']}
          rows={runners.map((runner) => ({
            id: runner.id,
            cells: [
              runner.name,
              runnerKind(runner.kind),
              status.groups.find((group) => group.id === runner.group_id)?.name ?? 'Unknown group',
              sentenceCase(runner.status),
              `${runner.running} of ${runner.capacity}`,
            ],
          }))}
        />
      </section>
      {root?.kind === 'anthropic' && (
        <section className={panel}>
          <h2 className="font-semibold">Claude Console</h2>
          <p className="mt-1 text-sm text-fg-muted">
            Watch this runner&apos;s agents, environments and sessions where Anthropic runs them.
          </p>
          <ConsoleLinks className="mt-3" providers={providers.data?.items ?? []} />
        </section>
      )}
      {pending > 0 && (
        <section className={panel}>
          <h2 className="font-semibold">Pending review</h2>
          <a className={textLink + ' text-sm'} href={href('/runner/proposals')}>
            Review {pending} pending {pending === 1 ? 'proposal' : 'proposals'}
          </a>
        </section>
      )}
      {warnings.length > 0 && (
        <section className={panel}>
          <h2 className="flex items-center gap-2 font-semibold">
            <TriangleAlert className="size-4 text-warn" aria-hidden /> Needs attention
          </h2>
          <ul className="mt-3 grid gap-2 text-sm">
            {warnings.map((item) => (
              <li key={item.href + item.name} className="flex flex-wrap gap-x-3">
                <a className={textLink} href={item.href}>
                  {item.name}
                </a>
                <span className="text-fg-muted">{item.reason}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <details
        id="runner-heartbeat"
        className={panel}
        open={diagnostics}
        onToggle={(event) => setDiagnostics(event.currentTarget.open)}
      >
        <summary className="cursor-pointer font-semibold">Runner diagnostics</summary>
        {status.last_heartbeat_at && (
          <p className="mt-2 text-sm text-fg-muted">
            Last heartbeat {new Date(status.last_heartbeat_at).toLocaleString()}
          </p>
        )}
        <VaultIdentityFingerprint publicKey={status.vault_identity_key} />
        <p className="mt-3 text-sm text-fg-muted">
          Sandboxes busy{' '}
          {busy != null && idle != null && busy + idle > 0
            ? `${Math.round((100 * busy) / (busy + idle))}%`
            : '—'}{' '}
          · Idle stops {sum('idle_stops') ?? '—'}
        </p>
      </details>
      <section id="runner-projects" className={panel}>
        <h2 className="font-semibold">Allowed projects</h2>
        {groupsShown.map((group) =>
          group.all_projects ? (
            // Task 16c: saving a list here would quietly narrow the group.
            <p key={group.id} className="mt-3 text-sm">
              {root?.title ?? runnerKind(group.kind)} is available to all projects. Choose projects
              in{' '}
              <a className={textLink} href="/settings/organization?tab=runners">
                Organization settings › Runners
              </a>
              .
            </p>
          ) : (
            <form
              key={`${group.id}:${group.projects.join()}`}
              className="mt-3 grid gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                assignment.mutate({
                  group: group.id,
                  projectIds: new FormData(event.currentTarget).getAll('projects').map(String),
                });
              }}
            >
              <fieldset className="grid gap-2" disabled={!editable || assignment.isPending}>
                <legend className="text-sm font-medium">
                  {root?.title ?? runnerKind(group.kind)}
                </legend>
                {projects.map((project) => (
                  <label className="flex items-center gap-2 text-sm" key={project.id}>
                    <input
                      className="accent-accent"
                      type="checkbox"
                      name="projects"
                      value={project.id}
                      defaultChecked={group.projects.includes(project.id)}
                    />
                    {project.title}
                  </label>
                ))}
                {editable && (
                  <Button className="w-fit" type="submit" variant="secondary">
                    Save allowed projects
                  </Button>
                )}
              </fieldset>
            </form>
          ),
        )}
        {assignment.error && (
          <p role="alert" className="text-danger">
            {runnerError(assignment.error)}
          </p>
        )}
      </section>
    </div>
  );
}
