import {
  CheckCircle2,
  GitPullRequest,
  ChevronDown,
  Circle,
  Coins,
  Layers3,
  Server,
  TriangleAlert,
} from 'lucide-react';
import { formatRelativeTime } from '../../lib/format';
import { FramedCard } from '../../ui/layout';
import { StatusPill } from '../../ui/status/StatusPill';
import type { BudgetOverview, Connection, Share } from './resources';
import type { Credential } from './Credentials';
import { useId, useState } from 'react';
import { useLocation } from '@tanstack/react-router';
import { providerKindLabel, sharedWith } from './resources';
import { textLink } from './runnerForms';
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
  proposalShown,
  rootOnline,
  useProposalGroups,
  useRunnerRoot,
  type ProposalSummary,
} from './roots';
import { ConsoleLinks } from './ClaudeConsole';

const functionLimits = {
  projects_100: '100 projects',
  bindings_100: '100 bindings per project',
  capability_256_kib: '256 KiB per capability',
};

function instanceStatus(status: string, error?: keyof typeof functionLimits | null) {
  const label = sentenceCase(status);
  if (!error) return label;
  return Object.hasOwn(functionLimits, error)
    ? `${label} · Functions disabled, limit exceeded (${functionLimits[error]})`
    : `${label} · Functions unavailable`;
}

function useSetupItems({
  online,
  profiles,
  hasProject,
  project,
  hasAgent,
  hasTool,
  runId,
  connectionLink,
}: {
  online: boolean;
  profiles?: readonly { verified_at?: string | null }[];
  hasProject: boolean;
  project?: string;
  hasAgent?: boolean;
  hasTool?: boolean;
  runId?: string;
  connectionLink?: string;
}) {
  const projectUrl = project ? `/p/${project}` : undefined;
  const { href } = useRunnerRoot();
  return [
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
}
export function Checklist(props: Parameters<typeof useSetupItems>[0]) {
  const items = useSetupItems(props);
  return <SetupList items={items} />;
}
function SetupList({
  items,
  inline = false,
}: {
  items: ReturnType<typeof useSetupItems>;
  inline?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const next = items.find((item) => !item.done);
  const complete = !next && !inline;
  return (
    <section
      className={cn(
        inline ? 'mt-4 border-t border-border pt-4' : panel,
        complete && !expanded && 'p-1',
      )}
    >
      {complete && (
        <Button
          variant="ghost"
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
          <span className="tabular-nums text-xs text-fg-muted">
            {items.filter((item) => item.done).length} of {items.length} complete
          </span>
        </div>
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

interface SetupProgress {
  missing_cost_limit?: boolean;
  agent_name?: string;
  project_id: string;
  group_id: string;
  agent_id: string;
  archived: boolean;
  has_tool: boolean;
  execution_id: string | null;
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
  const allowedProjects = projects.filter(
    ({ id, slug }) =>
      (!setupProject || id === setupProject || slug === setupProject) &&
      groupsShown.some((group) => group.all_projects || group.projects.includes(id)),
  );
  const setupQuery = new URLSearchParams();
  if (setupAgent) setupQuery.set('agent', setupAgent);
  if (setupConnection) setupQuery.set('connection', setupConnection);
  const progress = useRunnerQuery<Items<SetupProgress>>(
    status,
    setupQuery.size ? `/setup-progress?${setupQuery}` : '/setup-progress',
    allowedProjects.length > 0,
  );
  const byProject = new Map(allowedProjects.map((project) => [project.id, project]));
  const rows = (progress.data?.items ?? []).filter(
    (row) =>
      byProject.has(row.project_id) &&
      (!scoped || row.group_id === root?.key) &&
      (!setupAgent || (row.agent_id === setupAgent && !row.archived)),
  );
  // Rank link targets separately from completion. The working tool and the
  // successful step can belong to different agents, even in different projects.
  const agents = rows.filter((row) => !row.archived);
  const score = (row: SetupProgress) => Number(row.has_tool) + Number(Boolean(row.execution_id));
  const agent = agents.reduce<SetupProgress | undefined>(
    (best, row) => (!best || score(row) > score(best) ? row : best),
    undefined,
  );
  const project = agent ? byProject.get(agent.project_id) : allowedProjects[0];
  const runId =
    agent?.execution_id ?? rows.find((row) => row.execution_id)?.execution_id ?? undefined;
  const sharedProfiles = profiles.data?.items.filter(
    (profile) =>
      !allowedProjects.length || allowedProjects.some(({ id }) => sharedWith(profile.sharing, id)),
  );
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
  const isolation = runners.some((runner) => runner.sandbox_isolation === 'standard')
    ? 'No gVisor'
    : runners.some((runner) => runner.sandbox_isolation === 'gvisor') && 'gVisor';
  const totals = groups.data?.items;
  const sum = (key: 'busy_ms' | 'idle_ms' | 'idle_stops') =>
    totals?.some((group) => group[key] != null)
      ? totals.reduce((total, group) => total + (group[key] ?? 0), 0)
      : undefined;
  const busy = sum('busy_ms');
  const idle = sum('idle_ms');
  const setup = useSetupItems({
    online: root ? rootOnline(status, root) : status.status === 'online',
    profiles: sharedProfiles,
    hasProject: Boolean(project),
    project: project?.slug,
    hasAgent: Boolean(agent),
    hasTool: agents.some((row) => row.has_tool),
    runId,
    connectionLink:
      setupConnection && project && agent
        ? href(
            `/runner/agents/${project.slug}/${agent.agent_id}?tab=configuration&connection=${encodeURIComponent(setupConnection)}#agent-tools`,
          )
        : undefined,
  });
  const findings = [
    ...agents
      .filter((agent) => agent.missing_cost_limit)
      .map((agent) => (
        <span key={agent.agent_id}>
          Set a maximum step cost for{' '}
          <a
            className="text-accent underline"
            href={href(
              `/runner/agents/${byProject.get(agent.project_id)!.slug}/${agent.agent_id}?tab=configuration`,
            )}
          >
            {agent.agent_name || 'this Anthropic agent'}
          </a>
          .
        </span>
      )),
    ...(!runners.length ? ['Join a runner and start its processes.'] : []),
    ...(status.warnings ?? []),
    ...runners.flatMap((runner) => [
      ...(!['ready', 'online', 'busy'].includes(runner.status) || !runner.last_heartbeat_at
        ? [`${runner.name || 'A runner'} has no healthy heartbeat. Check the runner process.`]
        : []),
      ...(status.version && runner.version !== status.version
        ? [
            `${runner.name || runner.id} differs from the installation version. Deploy the same release to every process.`,
          ]
        : []),
      ...(['native', 'anthropic'].includes(runner.kind) && runner.decision_contract !== 1
        ? [
            `${runner.name || runner.id} has no supported decision contract. Check its gateway and vault.`,
          ]
        : []),
    ]),
    ...(profiles.isError || providers.isError
      ? ['Check runner API connectivity and catalog permissions.']
      : []),
    ...(providers.data && !providers.data.items.length ? ['Add a model provider.'] : []),
    ...(profiles.data && !profiles.data.items.length
      ? ['Add a model profile and share it with the project.']
      : []),
    ...(open?.length ? [`Review ${open.length} pending proposals.`] : []),
  ];
  const loadingSetup =
    projectsLoading || [profiles, progress].some((query) => query.isEnabled && query.isPending);
  const finished = !setupQuery.size && setup.every((item) => item.done);
  const stats =
    'grid min-w-0 grid-rows-[auto_2rem_auto] content-start gap-1 rounded-lg border border-edge bg-surface p-4 shadow-card';

  return (
    <div className="grid gap-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <section className={stats}>
          <h2 className="flex items-center gap-2 text-sm text-fg-muted">
            <Server className="size-4" aria-hidden /> Runner health
          </h2>
          <div className="flex items-center">
            <StatusPill
              status={status.status === 'online' ? 'succeeded' : 'waiting'}
              label={status.status === 'online' ? 'Online' : 'Offline'}
            />
          </div>
          <p className="text-xs text-fg-muted">
            {[status.version && `v${status.version}`, ...platforms, isolation]
              .filter(Boolean)
              .join(' · ') || 'Version unavailable'}
          </p>
        </section>
        <section className={stats}>
          <h2 className="flex items-center gap-2 text-sm text-fg-muted">
            <Coins className="size-4" aria-hidden /> Today’s spend
          </h2>
          <p className="text-xl leading-8 font-semibold tabular-nums">
            {daily && !scoped ? dollars(daily.spend) : usage.data ? dollars(model + compute) : '—'}
          </p>
          <a href={href('/runner/budgets')} className={textLink + ' text-xs'}>
            {daily
              ? `of ${dollars(daily.cap)} daily cap`
              : policy.data?.org_cost_per_day_usd != null
                ? `of ${dollars(Number(policy.data.org_cost_per_day_usd))} daily cap`
                : 'View budgets'}
            {scoped && (daily || policy.data?.org_cost_per_day_usd != null)
              ? ' across all runners'
              : ''}
          </a>
        </section>
        <section className={stats}>
          <h2 className="flex items-center gap-2 text-sm text-fg-muted">
            <Layers3 className="size-4" aria-hidden /> Running steps
          </h2>
          <p className="text-xl leading-8 font-semibold tabular-nums">{running}</p>
          <p className="text-xs text-fg-muted">
            {queued == null ? 'Queue count unavailable' : `${queued} queued`}
          </p>
        </section>
      </div>
      {pending > 0 && (
        <a
          className={
            textLink +
            ' flex items-center gap-2 rounded-lg border border-edge bg-surface px-4 py-3 text-sm shadow-card'
          }
          href={href('/runner/proposals')}
        >
          <GitPullRequest aria-hidden className="size-4" />
          Review {pending} pending {pending === 1 ? 'proposal' : 'proposals'}
        </a>
      )}
      {(warnings.length > 0 || Boolean(status.warnings?.length)) && (
        <section className={panel}>
          <h2 className="flex items-center gap-2 font-semibold">
            <TriangleAlert className="size-4 text-warn" aria-hidden /> Needs attention
          </h2>
          <ul className="mt-3 grid gap-2 text-sm">
            {status.warnings?.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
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
      {!loadingSetup && !finished && <SetupList key={root?.key} items={setup} />}
      <Rows
        title="Instances"
        label="Instances"
        numericColumns={['Running / capacity']}
        table={{
          searchable: runners.length > 10,
          filterColumns: runners.length > 10 ? ['Status'] : [],
        }}
        columns={['Name', 'Status', 'Version', 'Running / capacity', 'Last heartbeat']}
        rows={runners.map((runner) => ({
          id: runner.id,
          values: [
            runner.name,
            instanceStatus(runner.status, runner.function_error),
            runner.version,
            runner.running,
            runner.last_heartbeat_at,
          ],
          cells: [
            runner.name,
            <StatusPill
              className="h-auto min-h-[22px] whitespace-normal"
              status={
                runner.function_error
                  ? 'waiting'
                  : ['online', 'ready'].includes(runner.status)
                    ? 'succeeded'
                    : 'paused'
              }
              label={instanceStatus(runner.status, runner.function_error)}
            />,
            runner.version || 'Unknown',
            `${runner.running} of ${runner.capacity}`,
            runner.last_heartbeat_at == null ? (
              'Unavailable'
            ) : (
              <time
                dateTime={new Date(runner.last_heartbeat_at).toISOString()}
                title={new Date(runner.last_heartbeat_at).toLocaleString()}
              >
                {formatRelativeTime(runner.last_heartbeat_at)}
              </time>
            ),
          ],
        }))}
      />
      <section id="runner-projects" className="grid min-w-0 gap-2">
        <h2
          className={groupsShown.every((group) => group.all_projects) ? 'sr-only' : 'font-medium'}
        >
          Allowed projects
        </h2>
        {groupsShown.map((group) =>
          group.all_projects ? (
            // Task 16c: saving a list here would quietly narrow the group.
            <p key={group.id} className="text-sm">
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
              className="grid gap-2"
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
      {root?.kind === 'anthropic' && (
        <FramedCard title="Claude Console" bodyClassName="p-4">
          <p className="mt-1 text-sm text-fg-muted">
            Watch this runner&apos;s agents, environments and sessions where Anthropic runs them.
          </p>
          <ConsoleLinks className="mt-3" providers={providers.data?.items ?? []} />
        </FramedCard>
      )}
      <details
        id="runner-heartbeat"
        className={panel}
        open={diagnostics}
        onToggle={(event) => setDiagnostics(event.currentTarget.open)}
      >
        <summary className="cursor-pointer font-semibold">Runner diagnostics</summary>
        <h3 className="mt-3 font-medium">Doctor findings</h3>
        {findings.length ? (
          <ul className="list-disc pl-5">
            {findings.map((finding, index) => (
              <li key={index}>{finding}</li>
            ))}
          </ul>
        ) : (
          <p>{loadingSetup ? 'Checking runner…' : 'No issues found.'}</p>
        )}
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
        {!loadingSetup && finished && <SetupList items={setup} inline />}
      </details>
    </div>
  );
}
