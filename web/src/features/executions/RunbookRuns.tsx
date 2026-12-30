// A runbook's runs as a list beside the selected run (like Webhooks): the
// left pane names each run (what tells it apart, its status, when and who
// started it), the right pane is the run itself. The first run is selected
// until another is picked; the choice is in the URL (`?run=`). On a phone
// the list is the page and a run opens on its own page.
import { RunFilters } from './RunFilters';
import { Link } from '@tanstack/react-router';
import { ExternalLink, PlayCircle } from 'lucide-react';
import { useState } from 'react';
import { ApiError } from '../../api/client';
import { formatRelativeTime } from '../../lib/format';
import { EmptyState, ErrorState, Skeleton, SplitPane } from '../../ui/layout';
import { FilterBar, startedBy, triggerLabel } from '../../ui/lists';
import { DataTable } from '../../ui/lists/DataTable';
import { StatusPill } from '../../ui/status/StatusPill';
import { useDirectoryNames } from '../context/names';
import { useOrgContext } from '../context/OrgContext';
import { ExecutionDocumentPage } from '../execution/ExecutionDocumentPage';
import { useRunIdentities } from '../execution/runIdentity';
import type { RunView } from '../execution/views';
import { useNow } from '../home/hooks';
import type { ExecutionFilters } from './filters';
import { useExecutionSearch } from './hooks';

/** Below md the split stacks; a run then opens on its own page. */
const NARROW = '(max-width: 767px)';

export interface RunbookRunsProps {
  projectRef: string;
  /** The runbook (ID or slug): the list's fixed filter. */
  runbook: string;
  /** Its title: a run named just that is told apart by its inputs instead. */
  runbookTitle?: string | null;
  filters: ExecutionFilters;
  onFiltersChange(filters: ExecutionFilters): void;
  /** The run picked in the URL; the first run otherwise. */
  selected?: string;
  onSelect(executionId: string): void;
}

/** Who started a run, in words: "Webhook new_customer", "Jordan", "Service token". */
function starter(
  createdBy: string | null | undefined,
  nameOf: (userId: string) => string,
): string | undefined {
  const trigger = triggerLabel(createdBy);
  if (trigger) return trigger;
  const actor = startedBy(createdBy, nameOf);
  if (!actor) return undefined;
  if (actor.kind === 'human') return nameOf(actor.user_id);
  if (actor.kind === 'system') return 'System';
  return actor.name;
}

export function RunbookRuns({
  projectRef,
  runbook,
  runbookTitle,
  filters,
  onFiltersChange,
  selected,
  onSelect,
}: RunbookRunsProps) {
  const names = useDirectoryNames();
  const { resolveProject } = useOrgContext();
  const project = resolveProject(projectRef);
  const search = useExecutionSearch(project?.id, { ...filters, runbook });
  const entries = (search.data?.pages ?? []).flatMap((page) => page.items);
  const identities = useRunIdentities(
    entries.map((entry) => entry.id),
    names,
  );
  const now = useNow();
  const [view, setView] = useState<RunView>('graph');
  const current = selected ?? entries[0]?.id;

  const filterBar = (
    <RunFilters filters={filters} project={project?.id} onFiltersChange={onFiltersChange}>
      <FilterBar
        className="contents"
        additionalFiltersActive={Boolean(
          filters.actor || filters.text || filters.from || filters.to || filters.trigger,
        )}
        statuses={filters.statuses}
        onStatusChange={(statuses) => onFiltersChange({ ...filters, statuses })}
        tags={filters.tags}
        onTagsChange={(tags) => onFiltersChange({ ...filters, tags })}
        onReset={() => onFiltersChange({ statuses: [], runbook: '', tags: [] })}
      />
    </RunFilters>
  );

  if (search.isLoading) {
    return (
      <div className="grid min-w-0 grid-cols-1 gap-3">
        {filterBar}
        <div aria-busy="true" className="grid gap-2">
          <p role="status" className="sr-only">
            Loading runs…
          </p>
          <Skeleton className="h-64 w-full" />
        </div>
      </div>
    );
  }
  if (search.isError) {
    return (
      <div className="grid min-w-0 grid-cols-1 gap-3">
        {filterBar}
        <ErrorState
          className="w-full justify-self-center"
          message="Runs could not be loaded."
          code={search.error instanceof ApiError ? search.error.code : undefined}
          requestId={
            search.error instanceof ApiError ? (search.error.requestId ?? undefined) : undefined
          }
          onRetry={() => void search.refetch()}
        />
      </div>
    );
  }
  if (entries.length === 0) {
    const filtered = filters.statuses.length > 0 || filters.tags.length > 0;
    return (
      <div className="grid min-w-0 grid-cols-1 gap-3">
        {filterBar}
        <EmptyState
          icon={PlayCircle}
          title={filtered ? 'No runs match these filters' : 'No runs yet'}
          description={
            filtered
              ? 'Clear the filters to see every run of this runbook.'
              : 'Runs of this runbook show up here once one starts.'
          }
        />
      </div>
    );
  }

  return (
    <div className="grid gap-3">
      {filterBar}
      <SplitPane
        ariaLabel="Runs"
        fillViewport
        leftWidth="md:w-2/5"
        leftClassName="p-3 sm:p-4"
        rightClassName="hidden md:block"
        left={
          <DataTable
            label="Runbook runs"
            searchable={false}
            className="@container @max-[30rem]:[&_thead]:sr-only @max-[30rem]:[&_tr]:grid @max-[30rem]:[&_tr]:grid-cols-2 @max-[30rem]:[&_td]:min-w-0 @max-[30rem]:[&_td]:wrap-anywhere @max-[30rem]:[&_td]:py-1"
            columns={['Run', 'Status', 'Started', 'Initiator']}
            cursor={{
              hasMore: Boolean(search.hasNextPage),
              loading: search.isFetchingNextPage,
              loadMore: () => void search.fetchNextPage(),
            }}
            rows={entries.map((entry) => {
              const identity = identities.get(entry.id);
              const named = entry.title && entry.title !== runbookTitle;
              const label = named ? entry.title : (identity?.summary ?? entry.title ?? 'Run');
              const who = starter(entry.created_by, names.nameOf);
              return {
                id: entry.id,
                values: [label, entry.status, entry.created_at_ms, who],
                cells: [
                  <div data-slot="run-row" className="min-w-28">
                    <Link
                      to="/x/$exe"
                      params={{ exe: entry.id }}
                      aria-current={entry.id === current ? 'true' : undefined}
                      className="font-medium text-accent hover:underline"
                      onClick={(event) => {
                        if (
                          window.matchMedia?.(NARROW).matches ||
                          event.metaKey ||
                          event.ctrlKey ||
                          event.altKey ||
                          event.shiftKey
                        )
                          return;
                        event.preventDefault();
                        onSelect(entry.id);
                      }}
                    >
                      {label}
                    </Link>
                    {named && identity?.summary && (
                      <p className="text-xs text-fg-muted">{identity.summary}</p>
                    )}
                  </div>,
                  <StatusPill status={entry.status} />,
                  <span className="whitespace-nowrap">
                    {formatRelativeTime(entry.created_at_ms, now)}
                  </span>,
                  who ?? '—',
                ],
              };
            })}
          />
        }
        right={
          current ? (
            <div className="grid gap-3" data-testid="selected-run">
              <div className="flex justify-end">
                <Link
                  to="/x/$exe"
                  params={{ exe: current }}
                  className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
                >
                  Open the run’s own page
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                </Link>
              </div>
              <ExecutionDocumentPage
                key={current}
                executionId={current}
                view={view}
                onViewChange={setView}
              />
            </div>
          ) : null
        }
      />
    </div>
  );
}
