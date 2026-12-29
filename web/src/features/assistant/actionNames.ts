import { useCallback, useSyncExternalStore } from 'react';
import {
  useQueryClient,
  type InfiniteData,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import type { Schemas } from '../../api/client';
import { queryKeys } from '../../api/query-keys';
import type { Agent } from '../agents/AgentConfiguration';
import { executionSearchKey, type RunSearchPageData } from '../executions/hooks';
import { functionApi, type FunctionVersion } from '../functions/api';
import { runnerQueryOptions, runnerStatusKey, type RunnerStatus } from '../runner/api';
import { projectSkillsKey } from '../skills/hooks';
import type { Action } from './types';

const identifiers = {
  project: 'Project',
  project_id: 'Project',
  runbook: 'Runbook',
  runbook_id: 'Runbook',
  function: 'Function',
  function_id: 'Function',
  skill: 'Skill',
  skill_id: 'Skill',
  skill_hash: 'Skill',
  agent: 'Agent',
  agent_id: 'Agent',
  run: 'Run',
  run_id: 'Run',
  execution: 'Run',
  execution_id: 'Run',
} as const;
export function identifier(label: string) {
  const key = label.toLowerCase();
  return Object.hasOwn(identifiers, key) ? identifiers[key as keyof typeof identifiers] : undefined;
}

type Kind = (typeof identifiers)[keyof typeof identifiers];

// Only use successful reads in this session. A card must not fetch arbitrary
// IDs from tool input, infer names from the conversation or reuse stale data
// after a permission error.
function cachedName(client: QueryClient, action: Action, kind: Kind, id: string) {
  function read<T>(key: QueryKey) {
    const state = client.getQueryState<T>(key);
    return state?.status === 'success' ? state.data : undefined;
  }
  const org = read<Schemas['MeView']>(queryKeys.me)?.org.id;
  if (!org) return;
  const projects = read<Schemas['ProjectView'][]>(queryKeys.projects(org));
  const field = (key: string) => action.fields.find((f) => f.label === key)?.value;
  const ref =
    kind === 'Project' ? id : (field('project_id') ?? field('project') ?? action.project_id);
  const project = projects?.find((p) => p.id === ref || p.slug === ref);
  if (kind === 'Project') return project?.title;
  if (kind === 'Run') {
    const run = read<Schemas['ExecutionView']>(queryKeys.execution(id));
    if (run?.id === id && (!ref || (project && run.project_id === project.id))) return run.title;
    if (!project) return;
    const recent = read<InfiniteData<RunSearchPageData>>(
      executionSearchKey(project.id, { statuses: [], runbook: '', tags: [] }),
    );
    for (const page of recent?.pages ?? []) {
      const match = page.items.find((r) => r.id === id);
      if (match) return match.title;
    }
    return;
  }
  if (!project) return;
  const p = project.id;
  switch (kind) {
    case 'Runbook': {
      const book = read<Schemas['RunbookCatalogView'][]>(queryKeys.runbooks(p))?.find(
        (b) => b.runbook_id === id || b.slug === id,
      );
      return book?.title || book?.slug;
    }
    case 'Function':
      return read<{ items: FunctionVersion[] }>(functionApi.key(p))?.items.find(
        (f) => f.entry.version?.function_id === id,
      )?.entry.name;
    case 'Skill':
      return read<{ items: Schemas['SkillVersionView'][] }>(projectSkillsKey(p))?.items.find(
        (s) => s.hash === id,
      )?.name;
    case 'Agent': {
      const runner = read<RunnerStatus>(runnerStatusKey(org));
      if (!runner?.install_id || runner.install_id !== (field('install_id') ?? field('runner_id')))
        return;
      const path = `/projects/${p}/agents`;
      const details = read<Agent>(runnerQueryOptions(runner, `${path}/${id}`).queryKey);
      if (details?.id === id) return details.name;
      return read<{ items: Agent[] }>(runnerQueryOptions(runner, path).queryKey)?.items.find(
        (a) => a.id === id,
      )?.name;
    }
  }
}

// Subscribe to the name, not every cache write. The shell may still be
// loading its catalogs when a saved conversation is opened.
export function useActionName(action: Action, kind: Kind, id: string) {
  const client = useQueryClient();
  const subscribe = useCallback(
    (notify: () => void) =>
      client.getQueryCache().subscribe((event) => {
        if (event.type === 'updated' || event.type === 'removed') notify();
      }),
    [client],
  );
  return useSyncExternalStore(subscribe, () => cachedName(client, action, kind, id));
}
