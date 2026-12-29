import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import {
  AtSign,
  BookOpen,
  Bot,
  Braces,
  Check,
  ChevronDown,
  ChevronRight,
  Pin,
  Search,
  Sparkles,
} from 'lucide-react';
import { runbooksQueryOptions } from '../../api/hooks';
import { Button } from '../../ui/primitives/button';
import { Popover, PopoverContent, PopoverTrigger } from '../../ui/primitives/popover';
import type { Agent } from '../agents/AgentConfiguration';
import { functionApi } from '../functions/api';
import { runnerQueryOptions, type Items, type RunnerStatus } from '../runner/api';
import { projectAllowed } from '../runner/presentation';
import { runnerRoots } from '../runner/roots';
import { projectSkillsOptions } from '../skills/hooks';
import type { NamedSubject, Subject } from './types';

export interface Catalog {
  projects: readonly { id: string; title: string }[];
  scopes: readonly string[];
  runner?: RunnerStatus;
  functions: boolean;
  providerTypes?: string[];
}
type Kind = Subject['kind'];
const groups = {
  runbook: { label: 'Runbooks', icon: BookOpen, scope: 'runbooks:read' },
  function: { label: 'Functions', icon: Braces, scope: 'runbooks:read' },
  skill: { label: 'Skills', icon: Sparkles, scope: 'skills:read' },
  agent: { label: 'Agents', icon: Bot, scope: 'runner:read' },
};
export function subjectLabel(item: NamedSubject) {
  return groups[item.kind].label.slice(0, -1) + ' · ' + item.name;
}
function sameItem(a?: Subject | null, b?: Subject) {
  return (
    a?.kind === b?.kind &&
    a?.project_id === b?.project_id &&
    a?.id === b?.id &&
    a?.runner_id === b?.runner_id
  );
}
interface Selection {
  current?: NamedSubject | null;
  choose: (item: NamedSubject | null) => void;
}
type Entry = { item: NamedSubject; runner?: string; project: string };
const row =
  'flex min-h-11 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-hover focus-visible:bg-hover sm:min-h-9';
function Results({
  catalog,
  kind,
  search,
  current,
  choose,
}: Selection & { catalog: Catalog; kind: Kind; search: string }) {
  const { projects, runner } = catalog;
  const [limit, setLimit] = useState(30);
  // Keep each project's normal cache key and permissions. One inaccessible
  // project must not hide matches from another.
  const books = useQueries({
    queries:
      kind === 'runbook'
        ? projects.map((p) => ({ ...runbooksQueryOptions(p.id), retry: false }))
        : [],
  });
  const functions = useQueries({
    queries:
      kind === 'function'
        ? projects.map((p) => ({
            queryKey: functionApi.key(p.id),
            queryFn: () => functionApi.list(p.id),
            retry: false,
          }))
        : [],
  });
  const skills = useQueries({
    queries:
      kind === 'skill'
        ? projects.map((p) => ({ ...projectSkillsOptions(p.id), retry: false }))
        : [],
  });
  const allowed = kind === 'agent' ? projects.filter((p) => projectAllowed(runner, p.id)) : [];
  const agents = useQueries({
    queries: allowed.map((p) =>
      runnerQueryOptions<Items<Agent>>(runner, `/projects/${p.id}/agents`),
    ),
  });
  if (kind === 'agent' && (!runner?.install_id || runner.status !== 'online'))
    return <p className="p-2 text-xs text-fg-muted">Runner unavailable.</p>;
  const entries: Entry[] = [];
  projects.forEach(({ id: project_id, title: project }, i) => {
    if (books[i]?.isSuccess)
      books[i].data?.forEach((book) =>
        entries.push({
          project,
          item: { kind: 'runbook', id: book.runbook_id, name: book.title || book.slug, project_id },
        }),
      );
    if (functions[i]?.isSuccess)
      functions[i].data?.items.forEach(({ entry }) =>
        entries.push({
          project,
          item: { kind: 'function', id: entry.name, name: entry.name, project_id },
        }),
      );
    if (skills[i]?.isSuccess)
      skills[i].data?.items.forEach((skill) => {
        if (!skill.latest) return;
        entries.push({
          project,
          item: { kind: 'skill', id: skill.hash, name: skill.name, project_id },
        });
      });
  });
  if (kind === 'agent' && runner?.install_id) {
    const runner_id = runner.install_id;
    const roots = runnerRoots(runner, catalog.providerTypes);
    agents.forEach((query, i) => {
      const project = allowed[i]!;
      if (!query.isSuccess) return;
      query.data?.items.forEach((agent) => {
        const root = roots.find((r) => r.key === agent.group_id);
        if (!root || !(root.group.all_projects || root.group.projects.includes(project.id))) return;
        entries.push({
          runner: root.title,
          project: project.title,
          item: {
            kind: 'agent',
            id: agent.id,
            name: agent.name,
            project_id: project.id,
            runner_id,
          },
        });
      });
    });
  }
  const results = entries
    .filter(({ item, project, runner }) =>
      [item.name, project, runner].some((value) => value?.toLowerCase().includes(search)),
    )
    .sort(
      (a, b) =>
        (a.runner ?? '').localeCompare(b.runner ?? '') ||
        a.item.name.localeCompare(b.item.name) ||
        a.project.localeCompare(b.project),
    );
  const queries = [...books, ...functions, ...skills, ...agents];
  const loading = queries.some((q) => q.isLoading);
  return (
    <div className="pl-3">
      {queries.map(
        (q, i) =>
          q.isError && (
            <div role="alert" key={i} className="p-2 text-xs">
              Could not load {(kind === 'agent' ? allowed : projects)[i]?.title}.{' '}
              <Button variant="link" size="inline" onClick={() => void q.refetch()}>
                Retry
              </Button>
            </div>
          ),
      )}
      {results.slice(0, limit).map(({ item, project, runner }, i) => (
        <div key={JSON.stringify([item.project_id, item.id])}>
          {runner && results[i - 1]?.runner !== runner && (
            <h4 className="px-2 pt-2 text-xs font-medium text-fg-muted">{runner}</h4>
          )}
          <button
            type="button"
            data-subject-item=""
            className={row}
            aria-pressed={sameItem(current, item)}
            onClick={() => choose(item)}
          >
            <span className="min-w-0 flex-1 truncate" title={item.name}>
              {item.name}
            </span>
            <span className="max-w-[42%] truncate text-xs text-fg-muted" title={project}>
              {project}
            </span>
            {sameItem(current, item) && <Check className="size-4 shrink-0 text-accent" />}
          </button>
        </div>
      ))}
      {results.length > limit && (
        <Button variant="link" size="sm" onClick={() => setLimit(limit + 30)}>
          Show more ({results.length - limit})
        </Button>
      )}
      {loading ? (
        <p role="status" className="p-2 text-xs text-fg-muted">
          Loading…
        </p>
      ) : (
        !results.length &&
        !queries.some((q) => q.isError) && (
          <p className="p-2 text-xs text-fg-muted">
            {search ? 'No matches.' : 'No items available.'}
          </p>
        )
      )}
    </div>
  );
}

function Browser({ catalog, current, choose }: Selection & { catalog?: Catalog }) {
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<Kind>();
  const term = search.trim().toLowerCase();
  return (
    <>
      <label className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2.5 text-fg-muted">
        <Search className="size-4" aria-hidden />
        <input
          type="search"
          aria-label="Search items"
          placeholder="Search items or projects"
          className="min-w-0 flex-1 bg-transparent text-base text-fg placeholder:text-fg-muted focus:outline-none"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              if (term)
                e.currentTarget
                  .closest('[role="dialog"]')
                  ?.querySelector<HTMLButtonElement>('[data-subject-item]')
                  ?.click();
            }
          }}
        />
      </label>
      <div className="min-h-0 overflow-y-auto overscroll-contain p-1.5">
        <button type="button" className={row} aria-pressed={!current} onClick={() => choose(null)}>
          <span className="flex-1">No selection</span>
          <span className="text-xs text-fg-muted">General question</span>
          {!current && <Check className="size-4 text-accent" />}
        </button>
        <div className="my-1 border-t border-border" />
        {catalog &&
          (Object.keys(groups) as Kind[]).map((kind) => {
            const { label, icon: Icon, scope } = groups[kind];
            if (!catalog.scopes.includes(scope) || (kind === 'function' && !catalog.functions))
              return null;
            const open = !!term || kind === expanded;
            const Arrow = open ? ChevronDown : ChevronRight;
            return (
              <div key={kind}>
                <button
                  type="button"
                  className={row + ' font-medium'}
                  aria-expanded={open}
                  disabled={!!term}
                  onClick={() => setExpanded(open ? undefined : kind)}
                >
                  <Icon aria-hidden className="size-4 text-fg-muted" />
                  {label}
                  <Arrow aria-hidden className="ml-auto size-4 text-fg-muted" />
                </button>
                {open && (
                  <Results
                    catalog={catalog}
                    kind={kind}
                    search={term}
                    choose={choose}
                    current={current}
                  />
                )}
              </div>
            );
          })}
      </div>
    </>
  );
}

export function SubjectPicker({
  catalog,
  current,
  manual,
  page,
  onChange,
}: {
  catalog?: Catalog;
  current?: NamedSubject | null;
  manual: boolean;
  page?: NamedSubject;
  onChange: (item?: NamedSubject | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const label = current ? subjectLabel(current) : 'Choose an item';
  const Icon = manual && current ? Pin : current ? groups[current.kind].icon : AtSign;
  return (
    <div className="flex min-w-0 items-center gap-1">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="sm"
            className="min-w-0 shrink px-1.5 text-xs"
            title={label}
            aria-label={(manual && current ? 'Pinned · ' : '') + label}
          >
            <Icon aria-hidden />
            <span className="truncate">{label}</span>
            <ChevronDown aria-hidden />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="start"
          collisionPadding={12}
          aria-label="Choose an item"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
            const buttons = Array.from(
              event.currentTarget.querySelectorAll<HTMLElement>('input,button:not(:disabled)'),
            );
            const index = buttons.indexOf(event.target as HTMLElement);
            event.preventDefault();
            const next = event.key === 'ArrowDown' ? index + 1 : index - 1;
            buttons[(next + buttons.length) % buttons.length]?.focus();
          }}
          className="flex max-h-[min(30rem,var(--radix-popover-content-available-height))] w-[min(350px,calc(100vw-3rem))] flex-col overflow-hidden p-0"
        >
          <Browser
            current={current}
            catalog={catalog}
            choose={(item) => {
              onChange(item);
              setOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>
      {manual && (
        <Button
          variant="link"
          size="sm"
          className="px-1 text-xs"
          onClick={() => onChange()}
          title={page ? subjectLabel(page) : 'Follow the current page'}
        >
          {page ? 'Use this page' : 'Unpin'}
        </Button>
      )}
    </div>
  );
}
