import { useRunnerTitles } from '../runner/roots';
import { useEffect, useState } from 'react';
import { useIsFetching, useQueries, useQueryClient } from '@tanstack/react-query';
import { useMe } from '../../api/hooks';
import { queryKeys } from '../../api/query-keys';
import { useOrgContext } from '../context/OrgContext';
import type { RunbookView } from '../editor/hooks';
import { runnerQueryOptions, useRunnerStatus, type Items } from '../runner/api';
import { breakdownOptions, type Breakdown } from './api';
import { dateRange, type AnalyticsSearch, type Dimension, type Filters } from './filters';
import { valueLabel } from './format';

const namedFields = ['project', 'runner_group', 'runbook', 'agent'] as const;
type Agents = Items<{ id: string; name: string }>;

// Allow the current view to mount its reports (including those gated on a
// summary). Labels are optional and must never hold up those requests.
function useReportsIdle(view: string) {
  const fetching = useIsFetching({
    predicate: ({ queryKey: [kind, , resource] }) =>
      kind === 'analytics' || (kind === 'projects' && resource === 'runbooks'),
  });
  const [ready, setReady] = useState<string>();
  useEffect(() => {
    if (fetching) return;
    const frame = requestAnimationFrame(() => setReady(view));
    return () => cancelAnimationFrame(frame);
  }, [fetching, view]);
  return !fetching && ready === view;
}

export function useFilterNames(
  org: string,
  search: AnalyticsSearch,
  filters: Filters,
  runner = false,
) {
  const [picked, setPicked] = useState(new Map<string, string>());
  const optionKey = (field: Dimension, id: string) => org + ':' + field + ':' + id;
  function remember(field: Dimension, id: string, label: string) {
    if (label !== id) setPicked((previous) => new Map(previous).set(optionKey(field, id), label));
  }
  const client = useQueryClient();
  const me = useMe().data;
  const { resolveProject, projects, archivedProjects, isLoading } = useOrgContext();
  const runnerRead = me?.credential.scopes.includes('runner:read');
  const status = useRunnerStatus(
    (search.agent || search.runner_group) && runnerRead ? org : undefined,
  );
  const idle = useReportsIdle(JSON.stringify([org, filters, search.view]));
  const names = new Map(picked);
  const selected = new Set(
    namedFields.flatMap((field) => (search[field] ?? []).map((id) => optionKey(field, id))),
  );
  function add(field: Dimension, key: string, label?: string | null) {
    const id = optionKey(field, key);
    if (label && key !== label && selected.has(id)) names.set(id, label);
  }

  // Reuse results from the current report, filter menus and workspace catalogs.
  for (const [, data] of client.getQueriesData<Breakdown>({
    queryKey: ['analytics', org, 'breakdown'],
  })) {
    const field = namedFields.find((key) => key === data?.by);
    if (field && data && search[field])
      for (const row of data.items) add(field, row.key, row.label);
  }
  for (const id of search.project ?? []) add('project', id, resolveProject(id)?.title);
  const titles = useRunnerTitles(search.runner_group && runnerRead ? org : undefined);
  for (const [id, title] of titles) add('runner_group', id, title);
  for (const id of search.runbook ?? []) {
    const book = client.getQueryData<RunbookView>(queryKeys.runbook(id));
    if (book) add('runbook', id, book.title || book.slug);
  }
  const allProjects = [...projects, ...archivedProjects];
  for (const project of allProjects) {
    if (search.runbook) {
      const books = client.getQueryData<RunbookView[]>(queryKeys.runbooks(project.id));
      for (const book of books ?? []) add('runbook', book.runbook_id, book.title || book.slug);
    }
    if (search.agent && status.data) {
      const { queryKey } = runnerQueryOptions(status.data, `/projects/${project.id}/agents`);
      const agents = client.getQueryData<Agents>(queryKey);
      for (const agent of agents?.items ?? []) add('agent', agent.id, agent.name);
    }
  }

  // One recent directory per dimension for the session, independent of
  // selected IDs and dates. Never query every project's runner on a shared link.
  const group = runner ? filters.runner_group : undefined;
  // A project catalog covers the whole organization only with one project.
  const project = allProjects.length === 1 ? allProjects[0] : undefined;
  const queries = namedFields.flatMap((field) => {
    if (!search[field]?.some((id) => !names.has(optionKey(field, id)))) return [];
    const report = breakdownOptions(
      me,
      org,
      { ...dateRange(30), tz: filters.tz, runner_group: group },
      field,
    );
    const agents =
      field === 'agent' && project && runnerRead
        ? runnerQueryOptions<Agents>(status.data, `/projects/${project.id}/agents`)
        : undefined;
    return [
      {
        queryKey: ['analytics-labels', org, group, field],
        enabled: report.enabled && idle && !isLoading && !status.isLoading,
        staleTime: Infinity,
        gcTime: Infinity,
        retry: false,
        retryOnMount: false,
        queryFn: async ({ signal }: { signal: AbortSignal }) => {
          if (agents?.enabled) {
            const data = await agents.queryFn({ signal });
            return data.items.map(({ id, name }) => ({ field, key: id, label: name }));
          }
          const data = await report.queryFn({ signal });
          return data.items.map(({ key, label }) => ({ field, key, label }));
        },
      },
    ];
  });
  const results = useQueries({ queries });
  for (const result of results)
    for (const { field, key, label } of result.data ?? [])
      if (!names.has(optionKey(field, key))) add(field, key, label);
  function name(field: Dimension, value: string) {
    return names.get(optionKey(field, value)) ?? valueLabel(field, value);
  }
  return { name, remember };
}
