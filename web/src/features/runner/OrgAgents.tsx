import { useState, type ReactNode } from 'react';
import { filterChip } from '../../ui/lists/DataTable';
import { useQueries } from '@tanstack/react-query';
import { Bot } from 'lucide-react';
import { AgentsPage } from '../agents/AgentsPage';
import { EmptyState } from '../../ui/layout';
import { StatusPill } from '../../ui/status/StatusPill';
import { dollars } from '../execution/RunnerStep';
import type { Agent } from '../agents/AgentConfiguration';
import {
  runnerError,
  runnerQueryOptions,
  useRunnerQuery,
  type Items,
  type RunnerStatus,
} from './api';
import { groupServes, Rows, RunnerOffNote, sentenceCase } from './presentation';
import type { Connection, Environment, Project } from './resources';
import { Problem, textLink } from './runnerForms';
import { placement, RunnerLink, UnusedBadge, useRunnerRoot } from './roots';

/**
 * The Runner's Agents page: every agent across the allowed projects, or one
 * project's agents (create, edit, proposals) when a project is chosen.
 */
export function AgentsSection({
  status,
  projects,
  project,
  agent,
}: {
  status: RunnerStatus;
  projects: Project[];
  project?: string;
  agent?: string;
}) {
  const { admin } = useRunnerRoot();
  const [allProjects, setAllProjects] = useState(false);
  const all = admin && allProjects && !agent;
  const filter = admin && !agent && (
    <button
      type="button"
      aria-pressed={all}
      className={filterChip}
      onClick={() => setAllProjects(!all)}
    >
      All projects
    </button>
  );
  if (all) return <OrgAgents status={status} projects={projects} filters={filter} />;
  if (!project)
    return <Problem>Choose a project in the workspace switcher to see its agents.</Problem>;
  return <AgentsPage projectRef={project} toolbar={filter} />;
}

export function OrgAgents({
  status,
  projects,
  filters,
}: {
  status: RunnerStatus;
  projects: Project[];
  filters?: ReactNode;
}) {
  const { root, roots, href } = useRunnerRoot();
  // Several runners: this runner's agents; an agent of no runner shows under the first.
  const placed = (agent: Agent) => placement(({ key }) => key === agent.group_id, root, roots);
  const results = useQueries({
    queries: projects.map((project) =>
      runnerQueryOptions<Items<Agent>>(status, `/projects/${project.id}/agents`),
    ),
  });
  const environments = useRunnerQuery<Items<Environment>>(status, '/environments');
  const connections = useRunnerQuery<Items<Connection>>(status, '/mcp-servers');
  const usage = useRunnerQuery<Items<{ resource_id: string; cost_usd: string }>>(
    status,
    '/usage?level=agent&period=day',
  );
  const rows = results.flatMap((result, index) =>
    (result.data?.items ?? [])
      .filter((agent) => placed(agent).shown)
      .map((agent) => {
        const project = projects[index]!;
        const environment = environments.data?.items.find(
          (item) => item.id === agent.config?.environment_id,
        );
        const names = [...new Set(agent.config?.mcp?.map((tool) => tool.server_id))].map(
          (id) =>
            connections.data?.items.find((item) => item.id === id)?.name ??
            'Unavailable connection',
        );
        const runnerOff = !groupServes(status, agent.group_id, project.id);
        const total = usage.data?.items
          .filter((item) => item.resource_id === agent.id)
          .reduce((sum, item) => sum + Number(item.cost_usd), 0);
        return {
          id: agent.id,
          values: [agent.name, project.title, sentenceCase(agent.status), null, null, total],
          cells: [
            <div className="grid justify-items-start gap-1">
              <RunnerLink className={textLink} to={`/runner/agents/${project.slug}/${agent.id}`}>
                {agent.name}
              </RunnerLink>
              <UnusedBadge unused={placed(agent).unused} />
            </div>,
            <RunnerLink className={textLink} to={`/runner/agents/${project.slug}`}>
              {project.title}
            </RunnerLink>,
            <span className="flex flex-wrap items-start gap-2">
              <StatusPill
                status={agent.status === 'active' ? 'succeeded' : 'paused'}
                label={sentenceCase(agent.status)}
              />
              {runnerOff ? <RunnerOffNote /> : null}
            </span>,
            environment?.name ??
              (agent.config?.environment_id ? 'Unavailable environment' : 'Organization default'),
            names.join(', ') || 'None',
            total == null ? '—' : dollars(total),
          ],
        };
      }),
  );
  const failure = results.find((result) => result.error)?.error;
  return (
    <div className="grid gap-3">
      <Problem>{failure && runnerError(failure)}</Problem>
      {!rows.length && filters}
      {rows.length ? (
        <Rows
          label="Organization agents"
          table={{ filterColumns: ['Status'] }}
          filters={filters}
          columns={['Agent', 'Project', 'Status', 'Environment', 'Connections', 'Today’s spend']}
          rows={rows}
        />
      ) : results.some((result) => result.isPending) ? (
        <p role="status">Loading agents…</p>
      ) : (
        !failure && (
          <EmptyState
            icon={Bot}
            title="No runner agents"
            description="Create an agent in a project that has runner access."
            action={
              <a
                className={textLink}
                href={href(projects[0] ? `/runner/agents/${projects[0].slug}` : '/runner/overview')}
              >
                {projects[0] ? 'Open project Agents' : 'Open runner setup'}
              </a>
            }
          />
        )
      )}
    </div>
  );
}
