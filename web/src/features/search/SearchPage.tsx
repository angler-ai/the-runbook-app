import { destinations } from '../palette/destinations';
import { useMe, useProjects } from '../../api/hooks';
import { FramedCard } from '../../ui/layout/FramedCard';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { BookOpenText, NotebookPen, Play, Sparkles, UserRound } from 'lucide-react';
import { ApiError } from '../../api/client';
import { EmptyState, ErrorState, PageHeader, Skeleton } from '../../ui/layout';
import { Input } from '../../ui/primitives/input';
import { StatusPill } from '../../ui/status';
import { dataSummary } from '../execution/runIdentity';
import { ago } from '../home/model';
import { useNow } from '../home/hooks';
import { useUniversalSearch } from './hooks';

export function SearchPage({
  initialQuery,
  onQueryChange,
}: {
  initialQuery: string;
  onQueryChange(q: string): void;
}) {
  const now = useNow();
  const navigate = useNavigate();
  const [text, setText] = useState(initialQuery);
  const [q, setQ] = useState(initialQuery);
  useEffect(() => {
    const timer = setTimeout(() => {
      setQ(text);
      onQueryChange(text);
    }, 250);
    return () => clearTimeout(timer);
  }, [text, onQueryChange]);
  const search = useUniversalSearch(q);
  const data = search.data;
  const me = useMe();
  const projects = useProjects(me.data?.org.id);
  const term = q.trim().toLowerCase();
  const pages = term
    ? (projects.data ?? [])
        .filter((p) => !p.archived)
        .flatMap((p) =>
          destinations(me.data?.credential.scopes ?? [])
            .filter(
              (d) => d.allowed && [d.label, p.title, p.slug].join(' ').toLowerCase().includes(term),
            )
            .map((d) => ({ ...d, project: p })),
        )
    : [];
  const empty =
    pages.length === 0 &&
    data &&
    data.runbooks.length === 0 &&
    data.runs.length === 0 &&
    data.steps.length === 0 &&
    data.memory.length === 0 &&
    data.skills.length === 0;

  return (
    <>
      <PageHeader
        title="Search"
        description="Across every project you can read. Choosing a result switches to its project."
      />
      <form
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          setQ(text);
          onQueryChange(text);
        }}
      >
        <label className="sr-only" htmlFor="universal-search">
          Search everything
        </label>
        <Input
          id="universal-search"
          type="search"
          placeholder="Search runbooks, runs, steps, memory, skills…"
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </form>
      <div className="mt-6 grid gap-8">
        {q.trim() && search.isLoading ? (
          <div aria-busy="true" className="grid gap-2">
            <p role="status" className="sr-only">
              Searching…
            </p>
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : null}
        {search.isError ? (
          <ErrorState
            message="Search could not be completed."
            code={search.error instanceof ApiError ? search.error.code : undefined}
            requestId={
              search.error instanceof ApiError ? (search.error.requestId ?? undefined) : undefined
            }
            onRetry={() => void search.refetch()}
          />
        ) : null}
        {pages.length > 0 && (
          <FramedCard title="Project pages" bodyClassName="p-3">
            <ul>
              {pages.map((d) => (
                <li key={d.project.id + d.page} className="py-2">
                  <Link to={`/p/$project/${d.page}`} params={{ project: d.project.slug }}>
                    {d.project.title} · {d.label}
                  </Link>
                </li>
              ))}
            </ul>
          </FramedCard>
        )}
        {data && empty ? (
          <EmptyState
            title="Nothing matched"
            description={`Nothing in your projects matches “${q}”.`}
          />
        ) : null}
        {data && data.runbooks.length > 0 ? (
          <FramedCard
            title="Runbooks"
            icon={<BookOpenText className="size-4 text-fg-muted" aria-hidden="true" />}
          >
            <ul className="divide-y divide-border px-4 wrap-anywhere [&>li]:py-3">
              {data.runbooks.map((hit) => (
                <li key={hit.runbook_id} className="py-2">
                  <Link
                    className="text-accent underline"
                    to="/p/$project/runbooks/$rb/editor"
                    params={{ project: hit.project_slug, rb: hit.runbook_id }}
                  >
                    {hit.title}
                  </Link>{' '}
                  <span className="text-xs text-fg-muted">
                    {hit.project_slug} · {hit.slug}
                  </span>
                </li>
              ))}
            </ul>
          </FramedCard>
        ) : null}
        {data && data.runs.length > 0 ? (
          <FramedCard
            title="Runs"
            icon={<Play className="size-4 text-fg-muted" aria-hidden="true" />}
          >
            <ul className="divide-y divide-border px-4 wrap-anywhere [&>li]:py-3">
              {data.runs.map((hit) => (
                <li key={hit.id} className="flex flex-wrap items-center gap-2">
                  <Link className="text-accent underline" to="/x/$exe" params={{ exe: hit.id }}>
                    {hit.title || hit.id}
                  </Link>
                  <StatusPill status={hit.status} />
                  <span className="text-xs text-fg-muted">
                    {hit.project_slug}
                    {dataSummary(hit.fields) ? ` · ${dataSummary(hit.fields)}` : ''} · started{' '}
                    {ago(now - hit.created_at_ms)}
                  </span>
                </li>
              ))}
            </ul>
          </FramedCard>
        ) : null}
        {data && data.steps.length > 0 ? (
          <FramedCard
            title="Open steps"
            icon={<UserRound className="size-4 text-fg-muted" aria-hidden="true" />}
          >
            <ul className="divide-y divide-border px-4 wrap-anywhere [&>li]:py-3">
              {data.steps.map((hit) => (
                <li key={hit.step_run_id} className="py-2">
                  <button
                    type="button"
                    className="text-accent underline"
                    onClick={() =>
                      void navigate({ to: '/x/$exe', params: { exe: hit.execution_id } })
                    }
                  >
                    {hit.title}
                  </button>{' '}
                  <span className="text-xs text-fg-muted">
                    {hit.project_slug} · {hit.path}
                  </span>
                </li>
              ))}
            </ul>
          </FramedCard>
        ) : null}
        {data && data.memory.length > 0 ? (
          <FramedCard
            title="Memory"
            icon={<NotebookPen className="size-4 text-fg-muted" aria-hidden="true" />}
          >
            <ul className="divide-y divide-border px-4 wrap-anywhere [&>li]:py-3">
              {data.memory.map((hit) => (
                <li key={hit.memory_id} className="py-2">
                  <Link
                    className="text-accent underline"
                    to="/p/$project/memory"
                    params={{ project: hit.project_slug }}
                  >
                    {hit.title}
                  </Link>{' '}
                  <span className="text-xs text-fg-muted">{hit.project_slug}</span>
                </li>
              ))}
            </ul>
          </FramedCard>
        ) : null}
        {data && data.skills.length > 0 ? (
          <FramedCard
            title="Skills"
            icon={<Sparkles className="size-4 text-fg-muted" aria-hidden="true" />}
          >
            <ul className="divide-y divide-border px-4 wrap-anywhere [&>li]:py-3">
              {data.skills.map((hit) => (
                <li key={`${hit.project_id}-${hit.name}`} className="py-2">
                  <Link
                    className="text-accent underline"
                    to="/p/$project/skills"
                    params={{ project: hit.project_slug }}
                  >
                    {hit.name}
                  </Link>{' '}
                  <span className="text-xs text-fg-muted">{hit.project_slug}</span>
                </li>
              ))}
            </ul>
          </FramedCard>
        ) : null}
      </div>
    </>
  );
}
