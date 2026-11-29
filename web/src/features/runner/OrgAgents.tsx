import { useQueries } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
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
import { projectAllowed, Rows, sentenceCase } from './presentation';
import type { Connection, Environment, Project } from './resources';
import { Problem, selectClasses, textLink } from './runnerForms';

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
  const navigate = useNavigate();
  const allowed = projects.filter((item) => projectAllowed(status, item.id));
  const picker = (
    <label className="grid w-full gap-1 text-sm sm:max-w-xs">
      <span className="font-medium">Project</span>
      <select
        className={selectClasses}
        value={project ?? ''}
        onChange={(event) =>
          void navigate(
            event.target.value
              ? { to: '/runner/agents/$project', params: { project: event.target.value } }
              : { to: '/runner/agents' },
          )
        }
      >
        <option value="">All projects</option>
        {allowed.map((item) => (
          <option key={item.id} value={item.slug}>
            {item.title}
          </option>
        ))}
      </select>
    </label>
  );
  // One project: its agents, with the picker beside New agent. An agent's
  // own page has a link back instead of the picker.
  if (project) return <AgentsPage toolbar={agent ? undefined : picker} />;
  return (
    <div className="grid gap-4">
      {picker}
      <p className="text-sm text-fg-muted">
        Choose a project to create an agent or review its proposals.
      </p>
      <OrgAgents status={status} projects={allowed} />
    </div>
  );
}

export function OrgAgents({ status, projects }: { status: RunnerStatus; projects: Project[] }) {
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
    (result.data?.items ?? []).map((agent) => {
      const project = projects[index]!;
      const environment = environments.data?.items.find(
        (item) => item.id === agent.config?.environment_id,
      );
      const names = [...new Set(agent.config?.mcp?.map((tool) => tool.server_id))].map(
        (id) =>
          connections.data?.items.find((item) => item.id === id)?.name ?? 'Unavailable connection',
      );
      const total = usage.data?.items
        .filter((item) => item.resource_id === agent.id)
        .reduce((sum, item) => sum + Number(item.cost_usd), 0);
      return {
        id: agent.id,
        cells: [
          <Link
            className={textLink}
            to="/runner/agents/$project/$agent"
            params={{ project: project.slug, agent: agent.id }}
          >
            {agent.name}
          </Link>,
          <Link
            className={textLink}
            to="/runner/agents/$project"
            params={{ project: project.slug }}
          >
            {project.title}
          </Link>,
          <StatusPill
            status={agent.status === 'active' ? 'succeeded' : 'paused'}
            label={sentenceCase(agent.status)}
          />,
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
      {rows.length ? (
        <Rows
          label="Organization agents"
          stackOnMobile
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
                href={projects[0] ? `/runner/agents/${projects[0].slug}` : '/runner/overview'}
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
