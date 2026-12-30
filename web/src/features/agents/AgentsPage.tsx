import { useUnsavedForms } from '../runner/useUnsavedForms';
import { useDirectoryNames } from '../context/names';
import { useQueries } from '@tanstack/react-query';
import { useLocation, useParams, useNavigate, useSearch, Navigate } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { Plus } from 'lucide-react';
import { useMe } from '../../api/hooks';
import { Button } from '../../ui/primitives/button';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '../../ui/primitives/tabs';
import { useOrgContext } from '../context/OrgContext';
import { useMyProjectRole } from '../execution/hooks';
import { dollars } from '../execution/RunnerStep';
import {
  runnerError,
  supportsRunner06,
  runnerQueryOptions,
  useRunnerMutation,
  useRunnerQuery,
  useRunnerStatus,
  type Items,
  type Row,
  type RunnerStatus,
} from '../runner/api';
import { destination, type Credential } from '../runner/Credentials';
import {
  sharedWith,
  type AgentToolCall,
  type Connection,
  type Environment,
} from '../runner/resources';
import {
  groupServes,
  OfflineBanner,
  projectAllowed,
  Rows,
  RunnerOffNote,
  sentenceCase,
} from '../runner/presentation';
import {
  placement,
  RunnerLink,
  UnusedBadge,
  useRunnerNavigate,
  useRunnerRoot,
} from '../runner/roots';
import { StatusPill } from '../../ui/status/StatusPill';
import {
  Activity,
  decisionRows,
  rate,
  useDecisionReports,
  type ActivityData,
} from './AgentActivity';
import { Bindings } from './AgentBindings';
import { AgentConfiguration, type Agent } from './AgentConfiguration';
import { Versions, type AgentVersion } from './AgentVersions';
import { DataTable } from '../../ui/lists/DataTable';
import { RunnerSlot, RunnerDetailHeader } from '../runner/RunnerHeader';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '../../ui/primitives/dropdown-menu';
import { PendingProposals } from './Proposals';
import { TemplateForm } from './Templates';

type Profile = {
  id: string;
  name: string;
  model: string;
  provider_id?: string;
  sharing?: { projects: string | string[] };
};
type Usage = { resource_id: string; cost_usd: string | number };

function weeklyCosts(results: (Items<Usage> | undefined)[]) {
  const totals = new Map<string, number>();
  if (results.some((result) => result === undefined)) return undefined;
  for (const result of results) {
    for (const item of result?.items ?? []) {
      totals.set(item.resource_id, (totals.get(item.resource_id) ?? 0) + Number(item.cost_usd));
    }
  }
  return totals;
}

export function AgentAudit({
  status,
  path,
  projectAdmin,
}: {
  status: RunnerStatus;
  path: string;
  projectAdmin: boolean;
}) {
  const { nameOf } = useDirectoryNames(true);
  const [after, setAfter] = useState('0');
  const audit = useRunnerQuery<
    Items<{ seq: string; at: string; action: string; actor: { id?: string } }>
  >(status, `${path}/audit?after=${after}`, projectAdmin);
  if (!projectAdmin)
    return <p className="text-fg-muted">Project admins can read the agent audit log.</p>;
  if (audit.error)
    return (
      <p role="alert" className="text-danger">
        {runnerError(audit.error)}
      </p>
    );
  const entries = audit.data?.items ?? [];
  return (
    <div className="grid min-w-0 gap-3">
      <Rows
        label="Agent audit"
        columns={['Time', 'Action', 'Actor']}
        rows={entries.map((item) => ({
          id: item.seq,
          cells: [
            new Date(item.at).toLocaleString(),
            item.action,
            item.actor?.id ? <span title={item.actor.id}>{nameOf(item.actor.id)}</span> : '—',
          ],
        }))}
      />
      <div className="flex gap-2">
        {after !== '0' && (
          <Button variant="secondary" onClick={() => setAfter('0')}>
            First page
          </Button>
        )}
        {entries.length === 1000 && (
          <Button variant="secondary" onClick={() => setAfter(entries.at(-1)!.seq)}>
            Next page
          </Button>
        )}
      </div>
    </div>
  );
}

const detailTabs = [
  ['activity', 'Activity'],
  ['configuration', 'Configuration'],
  ['tools', 'Tools'],
  ['credentials', 'Credentials'],
  ['versions', 'Versions'],
  ['audit', 'Audit'],
] as const;

export function AgentsPage({
  toolbar,
  projectRef,
}: { toolbar?: ReactNode; projectRef?: string } = {}) {
  const params = useParams({ strict: false }) as { project?: string; agent?: string };
  const { tab, connection } = useSearch({ strict: false }) as { tab?: string; connection?: string };
  const { resolveProject, isLoading } = useOrgContext();
  const project = resolveProject(projectRef ?? params.project);
  const me = useMe();
  const statusQuery = useRunnerStatus(me.data?.org.id);
  const role = useMyProjectRole(project?.id, me.data?.user?.id);
  if (isLoading || statusQuery.isLoading) return <p role="status">Loading agents…</p>;
  if (statusQuery.error)
    return (
      <p role="alert" className="text-danger">
        {runnerError(statusQuery.error)}
      </p>
    );
  const status = statusQuery.data;
  if (!project || !status?.install_id)
    return <p className="text-fg-muted">This project is not allowed on the runner.</p>;
  const canWrite =
    projectAllowed(status, project.id) &&
    !project.archived &&
    me.data?.credential.scopes?.includes('runner:admin') &&
    me.data?.credential.actor_kind === 'human';
  return (
    <ProjectAgents
      key={project.id}
      project={project}
      status={status}
      asOf={statusQuery.dataUpdatedAt}
      selectedId={params.agent}
      tab={tab}
      guidedConnection={connection}
      admin={Boolean(canWrite && role === 'admin')}
      edit={Boolean(canWrite && (role === 'admin' || role === 'editor'))}
      projectAdmin={role === 'admin'}
      toolbar={toolbar}
    />
  );
}

function ProjectAgents({
  project,
  status,
  asOf,
  selectedId,
  tab,
  guidedConnection,
  admin,
  edit,
  projectAdmin,
  toolbar,
}: {
  project: { id: string; slug: string; title: string };
  status: RunnerStatus;
  asOf: number;
  selectedId?: string;
  tab?: string;
  guidedConnection?: string;
  admin: boolean;
  edit: boolean;
  projectAdmin: boolean;
  /** Controls shown beside New agent. */
  toolbar?: ReactNode;
}) {
  const runnerNavigate = useRunnerNavigate();
  const { root, roots, scoped } = useRunnerRoot();
  // Several runners: only this runner's agents.
  const placed = (agent: Agent) => placement(({ key }) => key === agent.group_id, root, roots);
  const path = `/projects/${project.id}/agents`;
  const listQuery = useRunnerQuery<Items<Agent>>(status, path);
  const [newAgent, setNewAgent] = useState(false);
  const templateCredentials = useRunnerQuery<Items<Credential>>(
    status,
    '/credentials',
    newAgent && admin,
  );

  const profiles = useRunnerQuery<Items<Profile>>(status, '/profiles');
  const providerList = useRunnerQuery<Items<{ id: string; type: string }>>(status, '/providers');
  const providerTypes = Object.fromEntries(
    (providerList.data?.items ?? []).map((provider) => [provider.id, provider.type]),
  );
  const shared = (profiles.data?.items ?? []).filter(
    ({ sharing }) =>
      sharing?.projects === 'all' ||
      (Array.isArray(sharing?.projects) && sharing.projects.includes(project.id)),
  );
  const environments = useRunnerQuery<Items<Environment>>(
    status,
    '/environments',
    admin || Boolean(selectedId),
  );
  const connections = useRunnerQuery<Items<Connection>>(
    status,
    '/mcp-servers',
    Boolean(selectedId || guidedConnection),
  );
  const sharedConnections =
    connections.data?.items.filter((item) => sharedWith(item.sharing, project.id)) ?? [];
  const guided = sharedConnections.find(({ id }) => id === guidedConnection);
  const agents = (listQuery.data?.items ?? []).filter((agent) => placed(agent).shown);
  const detail = useRunnerQuery<Agent>(status, `${path}/${selectedId ?? '-'}`, Boolean(selectedId));
  const selected = detail.data ?? agents.find((agent) => agent.id === selectedId);
  const days = Array.from({ length: 7 }, (_, offset) =>
    new Date(asOf - offset * 86_400_000).toISOString().slice(0, 10),
  );
  const usage = useQueries({
    queries: days.map((date) =>
      runnerQueryOptions<Items<Usage>>(status, `/usage?level=agent&period=day&date=${date}`),
    ),
  });
  const cost = weeklyCosts(usage.map((day) => day.data));
  // Under a runner, new agents default to its group (listed first).
  const groups = status.groups
    .filter((group) => groupServes(status, group.id, project.id))
    .sort((a, b) => Number(b.id === root?.key) - Number(a.id === root?.key));
  const mutation = useRunnerMutation(status);
  const online = status.status === 'online';
  // An agent opened under another runner (older links land on the first one)
  // moves to its own runner's root.
  const home = selected && roots.find(({ key }) => key === selected.group_id);
  if (scoped && home && home.key !== root?.key) {
    return (
      <Navigate
        to={`/runner/${encodeURIComponent(home.key)}/agents/${project.slug}/${selected!.id}` as '/'}
        search={
          {
            ...(tab && { tab }),
            ...(guidedConnection && { connection: guidedConnection }),
          } as never
        }
        hash
        replace
      />
    );
  }
  return (
    <div className="grid w-full min-w-0 gap-4">
      {!online && <OfflineBanner offline>{null}</OfflineBanner>}
      {selectedId ? (
        <div className="grid min-w-0 gap-3">
          {selected ? (
            <AgentDetail
              key={selected.id}
              agent={selected}
              status={status}
              path={`${path}/${selected.id}`}
              projectTitle={project.title}
              slug={project.slug}
              tab={tab}
              cost={cost?.get(selected.id) ?? (cost ? 0 : undefined)}
              groups={groups}
              profiles={shared}
              providerTypes={providerTypes}
              environments={environments.data?.items ?? []}
              connections={sharedConnections}
              guided={guided}
              guidedConnection={guidedConnection}
              projectId={project.id}
              admin={admin}
              edit={edit && online}
              projectAdmin={projectAdmin}
            />
          ) : (
            <p role={detail.error ? 'alert' : 'status'} className="text-fg-muted">
              {detail.error
                ? runnerError(detail.error)
                : online
                  ? 'Loading agent…'
                  : 'No cached details for this agent.'}
            </p>
          )}
        </div>
      ) : (
        <div className="grid min-w-0 gap-4">
          {guided && (
            <section className="rounded-lg border border-border bg-surface p-4">
              <h2 className="font-semibold">
                Grant {guided.name} tools in {project.title}
              </h2>
              <p className="text-sm text-fg-muted">
                {admin
                  ? 'Choose an agent below or create a new one.'
                  : 'A project administrator can grant tools and credentials.'}
              </p>
            </section>
          )}
          <RunnerSlot>
            {admin && (
              <Button disabled={!online} onClick={() => setNewAgent(!newAgent)}>
                {newAgent ? (
                  'Cancel new agent'
                ) : (
                  <>
                    <Plus aria-hidden /> New agent
                  </>
                )}
              </Button>
            )}
          </RunnerSlot>
          {newAgent && admin && (
            <TemplateForm
              groups={groups}
              profiles={shared}
              environments={environments.data?.items ?? []}
              credentials={(templateCredentials.data?.items ?? []).filter(
                (item) => item.status !== 'revoked' && sharedWith(item.sharing, project.id),
              )}
              disabled={!online}
              create={async (input) => {
                const result = (await mutation.mutateAsync({
                  path,
                  method: 'POST',
                  body: input,
                })) as { id: string };
                await runnerNavigate(`/runner/agents/${project.slug}/${result.id}`, {
                  hash: guidedConnection ? 'agent-tools' : undefined,
                  search: guidedConnection
                    ? { tab: 'configuration', connection: guidedConnection }
                    : {},
                });
                setNewAgent(false);
              }}
            />
          )}
          <PendingProposals status={status} project={project.id} />
          <DataTable
            numericColumns={['Running', 'Success rate', '7-day cost']}
            label="Project agents"
            filters={toolbar}
            loading={listQuery.isLoading}
            error={listQuery.error ? runnerError(listQuery.error) : undefined}
            onRetry={() => void listQuery.refetch()}
            unsortable={['Running', 'Success rate']}
            filterColumns={['Status']}
            columns={['Name', 'Status', 'Model', 'Running', 'Success rate', '7-day cost']}
            rows={agents.map((agent) => {
              const profile = profiles.data?.items.find(
                ({ id }) => id === agent.config?.profiles?.[0],
              );
              return {
                id: agent.id,
                values: [
                  agent.name,
                  sentenceCase(agent.status),
                  null,
                  null,
                  null,
                  cost?.get(agent.id),
                ],
                cells: [
                  <div className="grid justify-items-start gap-1">
                    <RunnerLink
                      to={`/runner/agents/${project.slug}/${agent.id}`}
                      hash={guidedConnection ? 'agent-tools' : undefined}
                      search={
                        guidedConnection
                          ? { tab: 'configuration', connection: guidedConnection }
                          : {}
                      }
                      className="font-medium text-accent underline-offset-4 hover:underline"
                    >
                      {agent.name}
                    </RunnerLink>
                    <UnusedBadge unused={placed(agent).unused} />
                  </div>,
                  <span className="flex flex-wrap items-start gap-2">
                    <StatusPill
                      status={agent.status === 'active' ? 'succeeded' : 'paused'}
                      label={sentenceCase(agent.status)}
                    />
                    {groupServes(status, agent.group_id, project.id) ? null : <RunnerOffNote />}
                  </span>,
                  profile
                    ? `${profile.name} (${profile.model})`
                    : agent.config?.profiles?.length
                      ? 'Unavailable profile'
                      : '—',
                  <AgentMetric
                    status={status}
                    path={`${path}/${agent.id}/activity`}
                    metric="running"
                  />,
                  <AgentMetric
                    status={status}
                    path={`${path}/${agent.id}/activity`}
                    metric="success_rate"
                  />,
                  cost ? dollars(cost.get(agent.id) ?? 0) : '—',
                ],
              };
            })}
          />
        </div>
      )}
    </div>
  );
}

function AgentMetric({
  status,
  path,
  metric,
}: {
  status: RunnerStatus;
  path: string;
  metric: 'running' | 'success_rate';
}) {
  const { data } = useRunnerQuery<ActivityData>(status, path);
  return metric === 'running' ? (data?.running ?? '—') : rate(data?.success_rate);
}

function AgentDetail({
  projectTitle,
  agent,
  status,
  path,
  slug,
  tab,
  cost,
  groups,
  profiles,
  providerTypes,
  environments,
  connections,
  guided,
  guidedConnection,
  projectId,
  admin,
  edit,
  projectAdmin,
}: {
  projectTitle: string;
  agent: Agent;
  status: RunnerStatus;
  path: string;
  slug: string;
  tab?: string;
  cost?: number;
  groups: { id: string; name: string; kind?: string }[];
  profiles: Profile[];
  providerTypes?: Record<string, string>;
  environments: Environment[];
  connections: Connection[];
  guided?: Connection;
  guidedConnection?: string;
  projectId: string;
  admin: boolean;
  edit: boolean;
  projectAdmin: boolean;
}) {
  const navigate = useNavigate();
  const checks = useUnsavedForms();
  const hash = useLocation({ select: (location) => location.hash });
  const selectedTab = hash.startsWith('agent-')
    ? 'configuration'
    : detailTabs.some(([id]) => id === tab)
      ? tab
      : 'activity';
  // Keep the form mounted after the first visit without loading the tool picker on every agent.
  const [visitedConfiguration, setVisitedConfiguration] = useState(false);
  if (selectedTab === 'configuration' && !visitedConfiguration) setVisitedConfiguration(true);
  const activity = useRunnerQuery<ActivityData>(
    status,
    `${path}/activity`,
    selectedTab === 'activity',
  );
  // R1-D2: decision runs claim the approval's step run; their outcome is
  // on the run's report.
  const decisionReports = useDecisionReports(activity.data?.recent, selectedTab === 'activity');
  const calls = useRunnerQuery<Items<AgentToolCall>>(
    status,
    `${path}/tool-calls`,
    selectedTab === 'tools',
  );
  const versions = useRunnerQuery<Items<AgentVersion>>(
    status,
    `${path}/versions`,
    selectedTab === 'versions',
  );
  const credentials = useRunnerQuery<Items<Credential>>(
    status,
    '/credentials',
    selectedTab === 'credentials' ||
      (selectedTab === 'configuration' && admin && status.status === 'online'),
  );
  const mutation = useRunnerMutation(status);
  const [baseVersion, setBaseVersion] = useState(agent.current_version_id);
  const save = async (body: Row) => {
    const saved = (await mutation.mutateAsync({
      path,
      method: 'PATCH',
      body: supportsRunner06(status.version) ? { ...body, expected_version_id: baseVersion } : body,
    })) as { version_id?: string };
    if (saved?.version_id) setBaseVersion(saved.version_id);
  };
  const [archive, setArchive] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string }>();
  async function operate(action: 'pause' | 'archive') {
    setNotice(undefined);
    try {
      await mutation.mutateAsync({
        path: action === 'pause' ? `${path}/pause` : path,
        method: action === 'pause' ? 'POST' : 'DELETE',
      });
      setArchive(false);
      setNotice({ error: false, text: action === 'pause' ? 'Agent paused.' : 'Agent archived.' });
    } catch (error) {
      setNotice({ error: true, text: runnerError(error) });
    }
  }
  const manage = admin && status.status === 'online';
  const tools = agent.ceiling?.tools ?? [];
  const credentialBindings = agent.config?.credentials ?? [];
  const readError = (error: unknown) =>
    error ? (
      <p role="alert" className="text-danger">
        {runnerError(error)}
      </p>
    ) : null;
  return (
    <>
      <RunnerDetailHeader
        className="mb-1"
        title={agent.name}
        status={
          <StatusPill
            status={agent.status === 'active' ? 'succeeded' : 'paused'}
            label={sentenceCase(agent.status)}
          />
        }
        description={
          <>
            {agent.description}
            <span className="mt-1 block text-xs">Project · {projectTitle}</span>
          </>
        }
        actions={
          manage &&
          agent.status !== 'archived' &&
          (archive ? (
            <>
              <Button
                variant="destructive"
                disabled={mutation.isPending}
                onClick={() => void operate('archive')}
              >
                Confirm archive
              </Button>
              <Button
                variant="secondary"
                disabled={mutation.isPending}
                onClick={() => setArchive(false)}
              >
                Cancel
              </Button>
            </>
          ) : (
            <>
              {agent.status === 'active' && (
                <Button
                  variant="secondary"
                  disabled={mutation.isPending}
                  onClick={() => void operate('pause')}
                >
                  Pause agent
                </Button>
              )}
              {agent.status === 'paused' && (
                <Button asChild variant="secondary">
                  <RunnerLink
                    to={`/runner/agents/${slug}/${agent.id}`}
                    search={{ tab: 'configuration', connection: guidedConnection }}
                    hash="agent-status"
                  >
                    Resume agent
                  </RunnerLink>
                </Button>
              )}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="secondary" disabled={mutation.isPending}>
                    More
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem destructive onSelect={() => setArchive(true)}>
                    Archive agent
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ))
        }
      />
      {notice && (
        <p
          role={notice.error ? 'alert' : 'status'}
          className={notice.error ? 'text-danger' : 'text-success'}
        >
          {notice.text}
        </p>
      )}
      {hash === 'agent-status' && manage && agent.status === 'paused' && (
        <p role="status">
          To resume this agent, change Status to Active and save the configuration.
        </p>
      )}
      <Tabs
        className="min-w-0"
        value={selectedTab}
        onValueChange={(value) =>
          void navigate({
            to: '.',
            search: { project: slug, tab: value, connection: guidedConnection } as never,
            replace: true,
          })
        }
      >
        <TabsList className="flex-wrap gap-y-0 max-sm:gap-x-4" aria-label="Agent details">
          {detailTabs.map(([id, label]) => (
            <TabsTrigger key={id} value={id}>
              {label}
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="activity">
          {readError(activity.error)}
          {activity.data?.blocked?.length ? (
            <section className="mb-4 rounded-lg border border-border bg-surface p-4 text-sm">
              <h3 className="mb-1 font-semibold">Blocked access in the last seven days</h3>
              <ul>
                {activity.data.blocked.map(({ target, layer, execution_id }, i) => (
                  <li key={i} className="break-words">
                    {target} ·{' '}
                    {layer ? (
                      <a
                        className="text-accent underline"
                        href={
                          layer === 'organization'
                            ? '/runner/policy'
                            : layer === 'environment'
                              ? '/runner/environments'
                              : layer === 'connection'
                                ? '/runner/connections'
                                : layer === 'step'
                                  ? execution_id
                                    ? '/x/' + encodeURIComponent(execution_id)
                                    : '?tab=configuration'
                                  : '?tab=configuration'
                        }
                      >
                        Blocked by {layer} policy
                      </a>
                    ) : (
                      'Blocked by policy'
                    )}
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <Activity
            activity={activity.data}
            cost={cost}
            project={slug}
            decisions={decisionRows(activity.data?.recent ?? [], decisionReports)}
          />
        </TabsContent>
        <TabsContent
          value="configuration"
          forceMount={visitedConfiguration || undefined}
          hidden={selectedTab !== 'configuration'}
        >
          {guidedConnection && !guided && (
            <p role="status" className="mb-2 text-sm text-fg-muted">
              The requested connection must be shared with this project before you can grant its
              tools.
            </p>
          )}
          <AgentConfiguration
            anchor={selectedTab === 'configuration' ? hash : undefined}
            checks={checks}
            agent={agent}
            guided={guided}
            projectSlug={slug}
            canEdit={edit && !mutation.isPending}
            admin={admin}
            groups={groups}
            profiles={profiles}
            providerTypes={providerTypes}
            environments={environments}
            connections={connections}
            projectId={projectId}
            status={status}
            credentials={(credentials.data?.items ?? []).filter(
              (item) => item.status !== 'revoked' && sharedWith(item.sharing, projectId),
            )}
            save={save}
          />
        </TabsContent>
        <TabsContent value="tools">
          {readError(calls.error)}
          <Bindings
            kind="tools"
            editable={false}
            initial={agent.config?.mcp ?? []}
            rows={tools.map((tool) => {
              const matching = calls.data?.items.filter(
                (call) => call.tool === tool.name && call.server_id === tool.server_id,
              );
              return {
                id: `${tool.server_id}/${tool.name}`,
                cells: [
                  <>
                    <span className="font-medium">{tool.name}</span>
                    <p className="text-xs text-fg-muted">
                      {connections.find((item) => item.id === tool.server_id)?.name ??
                        'Unavailable connection'}
                    </p>
                  </>,
                  tool.label,
                  matching?.length ?? '—',
                  matching?.filter((call) => call.error).length ?? '—',
                ],
              };
            })}
          />
          {calls.data?.archived && (
            <section className="mt-4 grid gap-2" aria-label="Archived tool calls">
              <h3 className="text-sm font-medium">Archived tool calls</h3>
              <ul className="grid gap-2">
                {calls.data.items
                  .filter((call) => call.archived)
                  .map((call) => (
                    <li key={call.id} className="rounded-md border border-border p-3 text-sm">
                      <p>
                        {call.tool} · {call.error ? 'Failed' : 'Succeeded'}
                      </p>
                      <RunnerLink
                        to={`/runner/agents/${encodeURIComponent(slug)}/transcripts/${encodeURIComponent(call.step_run_id)}`}
                        search={{ claim_id: undefined }}
                        className="font-medium text-accent underline-offset-4 hover:underline"
                      >
                        {call.step_run_id}
                      </RunnerLink>
                      <p className="text-xs text-fg-muted">
                        Archived on {call.archived_at}; read-only.
                      </p>
                    </li>
                  ))}
              </ul>
            </section>
          )}
        </TabsContent>
        <TabsContent value="credentials">
          {readError(credentials.error)}
          <Bindings
            kind="credentials"
            editable={manage}
            initial={credentialBindings}
            choices={(credentials.data?.items ?? []).filter(
              (item) => item.status !== 'revoked' && sharedWith(item.sharing, projectId),
            )}
            save={async (bindings) => save({ credentials: bindings })}
            rows={credentialBindings.map((binding) => {
              const record = credentials.data?.items.find(({ id }) => id === binding.credential_id);
              const name =
                record?.name ??
                agent.ceiling?.credentials?.find(({ id }) => id === binding.credential_id)?.name;
              return {
                id: `${binding.credential_id}/${binding.delivery}`,
                cells: [
                  name ?? 'Unavailable credential',
                  binding.delivery,
                  record ? destination(record) : '—',
                ],
              };
            })}
          />
        </TabsContent>
        <TabsContent value="versions">
          {readError(versions.error)}
          <Versions versions={versions.data?.items ?? []} restore={manage ? save : undefined} />
        </TabsContent>
        <TabsContent value="audit">
          <AgentAudit status={status} path={path} projectAdmin={projectAdmin} />
        </TabsContent>
      </Tabs>
    </>
  );
}
