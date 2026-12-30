import { HomeQuestion } from '../assistant/AssistantHost';
import { WaitingReviews } from '../functions/WaitingReviews';
import { WeeklyFigures } from './WeeklyFigures';
import { RunProgress } from './RunProgress';
import { Link } from '@tanstack/react-router';
import {
  ArrowRight,
  Bot,
  Check,
  CheckCircle2,
  CircleCheck,
  CircleDashed,
  Clock3,
  FilePlus2,
  Hand,
  Play,
  ShieldCheck,
  Terminal,
  UserRound,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { toast } from 'sonner';
import { ApiError } from '../../api/client';
import { useMe, useRunbooks } from '../../api/hooks';
import { RunMarkdown } from '../../ui/execution/RunMarkdown';
import { FramedCard, Skeleton } from '../../ui/layout';
import { Button, buttonVariants } from '../../ui/primitives/button';
import { cn } from '../../ui/primitives/cn';
import { StatusPill, WaitBadge } from '../../ui/status';
import { dataSummary, useRunIdentities } from '../execution/runIdentity';
import { ProjectSkeleton } from '../context/ProjectGate';
import { useOrgContext } from '../context/OrgContext';
import { useDirectoryNames } from '../context/names';
import { SummarizeButton, SummaryCard } from '../summaries/Summary';
import { useSummary } from '../summaries/useSummary';
import type { SummarySubject } from '../summaries/api';
import { nativeSelectClasses } from '../../ui/primitives/input';
import { CreateRunbookDialog } from '../editor/CreateRunbookDialog';
import { editorPermissions } from '../editor/hooks';
import { useInbox } from '../inbox/hooks';
import {
  displayTitle,
  healthCounts,
  hasRunData,
  runHealth,
  type RunbookRow,
} from '../runbooks/catalog';
import { StartRunDialog } from '../start/StartRunDialog';
import {
  HOME_LIST_LIMIT,
  HOME_WINDOW_DAYS,
  useNow,
  useRecentRuns,
  useRunDocuments,
  useRunsWithStatus,
  type RecentRuns,
} from './hooks';
import {
  ALL_PASSED_NOTE,
  OPEN_STATUSES,
  elapsed,
  failingStep,
  firstName,
  greeting,
  needsYou,
  principalActor,
  quietFailedNote,
  runActivity,
  shortAge,
  ago,
  todayRuns,
  waitingOn,
  windowStart,
  type RunDocument,
  type RunEntry,
} from './model';

/** The one command that gives an agent The Runbook's skill. */
export const AGENT_SKILL_COMMAND = 'runbook skill install --agent claude --therunbook';

export function HomePage({ projectRef, now: nowProp }: { projectRef: string; now?: number }) {
  const { resolveProject } = useOrgContext();
  const project = resolveProject(projectRef);
  const me = useMe();
  const { canWrite } = editorPermissions(me.data?.credential.scopes);
  // Ticks (every 30 s and on returning to the tab), so ages advance and
  // "today", the 7-day window and the greeting's date turn over at midnight.
  const now = useNow(nowProp);
  const runbooks = useRunbooks(project?.id);
  const [startOpen, setStartOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);

  if (!project) {
    return <ProjectSkeleton />;
  }
  const rows = (runbooks.data ?? []) as RunbookRow[];
  const empty = runbooks.isSuccess && rows.length === 0;

  return (
    <div
      data-slot="home"
      className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)] gap-[18px] wrap-anywhere"
    >
      <GreetingStrip
        name={firstName(me.data?.user?.name)}
        project={project}
        now={now}
        canWrite={canWrite}
        canStart={rows.length > 0}
        onStart={() => setStartOpen(true)}
        onCreate={() => setCreateOpen(true)}
      />
      <HomeQuestion />
      <WaitingReviews project={project.id} />{' '}
      {empty ? (
        <GettingStarted
          projectRef={project.slug}
          canWrite={canWrite}
          onCreate={() => setCreateOpen(true)}
        />
      ) : (
        <>
          <NeedsYou projectId={project.id} now={now} />
          <WeeklyFigures projectId={project.id} now={now} />
          <RunningNow projectId={project.id} projectRef={project.slug} now={now} runbooks={rows} />
          <Failed projectId={project.id} projectRef={project.slug} now={now} runbooks={runbooks} />
          <div className="grid min-w-0 items-start gap-[18px] lg:grid-cols-2">
            <Health
              projectId={project.id}
              projectRef={project.slug}
              now={now}
              runbooks={runbooks}
            />
            <Activity projectId={project.id} projectRef={project.slug} now={now} />
          </div>
        </>
      )}
      {canWrite ? (
        <CreateRunbookDialog
          open={createOpen}
          onOpenChange={setCreateOpen}
          projectId={project.id}
          projectRef={project.slug}
        />
      ) : null}
      <StartRunDialog
        open={startOpen}
        onOpenChange={setStartOpen}
        projectId={project.id}
        projectRef={project.slug}
        runbooks={rows}
      />
    </div>
  );
}

// ---- Greeting strip

/** Copies `text`; says "Copied" on the button and to screen readers for 2 s. */
function CopyCommandButton({
  text,
  what,
  children,
  size,
}: {
  text: string;
  what: string;
  children: ReactNode;
  size?: 'sm';
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  function copy() {
    const write = navigator.clipboard?.writeText(text);
    if (!write) {
      toast.error('Could not copy; select the command instead.');
      return;
    }
    void write.then(
      () => setCopied(true),
      () => toast.error('Could not copy; select the command instead.'),
    );
  }
  return (
    <>
      <Button variant="secondary" size={size} onClick={copy} title={text}>
        {copied ? (
          <>
            <Check aria-hidden="true" />
            Copied
          </>
        ) : (
          children
        )}
      </Button>
      <span role="status" className="sr-only">
        {copied ? `${what} copied: ${text}` : ''}
      </span>
    </>
  );
}

/** The greeting, the page's actions and the summary asked for there. */
function GreetingStrip({
  name,
  project,
  now,
  canWrite,
  canStart,
  onStart,
  onCreate,
}: {
  name: string;
  project: { id: string; title: string };
  now: number;
  canWrite: boolean;
  canStart: boolean;
  onStart(): void;
  onCreate(): void;
}) {
  const date = new Date(now).toLocaleDateString([], {
    weekday: 'long',
    month: 'long',
    day: 'numeric',
  });
  const several = useOrgContext().projects.length > 1;
  const [everywhere, setEverywhere] = useState(false);
  const subject = (all: boolean): SummarySubject =>
    all ? { kind: 'home' } : { kind: 'project', project_id: project.id };
  const summary = useSummary(subject(several && everywhere));
  return (
    <>
      <section
        aria-labelledby="home-greeting"
        data-slot="home-greeting"
        className="mb-1 flex min-w-0 flex-col gap-3 md:flex-row md:items-center md:justify-between"
      >
        <div className="min-w-0">
          <h1 id="home-greeting" className="text-xl font-semibold tracking-[-0.02em] text-fg">
            {greeting(new Date(now))}
            {name ? `, ${name}` : ''}
          </h1>
          <p className="mt-0.5 text-xs text-fg-muted">
            {date} · {project.title}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <SummarizeButton state={summary} />
          {canWrite ? (
            <Button variant="secondary" onClick={onCreate}>
              <FilePlus2 aria-hidden="true" />
              New runbook
            </Button>
          ) : null}
          <CopyCommandButton text={AGENT_SKILL_COMMAND} what="Agent setup command">
            <Bot aria-hidden="true" />
            Create with your agent
          </CopyCommandButton>
          <Button onClick={onStart} disabled={!canStart}>
            <Play aria-hidden="true" />
            Start a run
          </Button>
        </div>
      </section>
      <SummaryCard
        state={summary}
        scope={
          several && (
            <select
              aria-label="Summary covers"
              className={cn(nativeSelectClasses, 'w-auto sm:h-7')}
              value={everywhere ? 'all' : 'project'}
              onChange={(event) => {
                const all = event.target.value === 'all';
                setEverywhere(all);
                void summary.start({ next: subject(all) });
              }}
            >
              <option value="project">This project</option>
              <option value="all">All projects</option>
            </select>
          )
        }
      />
    </>
  );
}

// ---- Section frame

function Section({
  id,
  title,
  icon: Icon,
  count,
  viewAll,
  note,
  children,
  className,
}: {
  id: string;
  title: string;
  icon: LucideIcon;
  count?: ReactNode;
  viewAll?: { to: string; label: string; search?: Record<string, string> };
  /** One muted line under the heading: what the section covers. */
  note?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div data-slot={`home-${id}`} className={cn('min-w-0', className)}>
      <FramedCard
        title={title}
        icon={<Icon className="text-fg-muted" />}
        count={count}
        bodyClassName="overflow-hidden"
        action={
          viewAll ? (
            <Link
              to={viewAll.to}
              search={viewAll.search}
              className="gap-1 hover:underline"
              aria-label={viewAll.label}
            >
              {id === 'needs-you' ? 'Open inbox' : 'View all'}
              <ArrowRight className="size-3" aria-hidden="true" />
            </Link>
          ) : null
        }
      >
        {note ? <p className="sr-only">{note}</p> : null}
        {children}
      </FramedCard>
    </div>
  );
}

function Card({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('rounded-lg border border-border bg-surface', className)}>{children}</div>
  );
}

function SectionSkeleton({ rows = 3, label }: { rows?: number; label: string }) {
  return (
    <div aria-busy="true" className="grid gap-3 p-4">
      <p role="status" className="sr-only">
        Loading {label}…
      </p>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-10 w-full" />
      ))}
    </div>
  );
}

function SectionError({ what, error, onRetry }: { what: string; error: unknown; onRetry(): void }) {
  const code = error instanceof ApiError ? error.code : undefined;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 p-4">
      <p role="alert" className="text-sm text-fg">
        {what} could not be loaded.
        {code ? <span className="ml-1 text-xs text-fg-muted tabular-nums">{code}</span> : null}
      </p>
      <Button variant="secondary" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}

function SectionEmpty({
  icon: Icon,
  children,
  tone = 'ok',
}: {
  icon: LucideIcon;
  children: ReactNode;
  /** `neutral` when the empty state is not plainly good news. */
  tone?: 'ok' | 'neutral';
}) {
  return (
    <div className="flex items-center gap-3 px-4 py-5 text-sm text-fg-muted">
      <Icon
        className={cn('size-4 shrink-0', tone === 'ok' ? 'text-mint-text' : 'text-fg-muted')}
        aria-hidden="true"
      />
      <p>{children}</p>
    </div>
  );
}

const rowLink =
  'flex min-w-0 items-start gap-3 px-4 py-3 hover:bg-hover focus-visible:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus';

// ---- Needs you

function NeedsYou({ projectId, now }: { projectId: string; now: number }) {
  const inbox = useInbox();
  const { items, total } = needsYou(inbox.data?.items ?? [], projectId, HOME_LIST_LIMIT);
  const identities = useRunIdentities(
    items.map((task) => task.execution_id),
    useDirectoryNames(),
  );
  return (
    <Section
      id="needs-you"
      title="Needs you"
      icon={Hand}
      count={inbox.data ? (inbox.data.truncated ? `${total}+` : total) : undefined}
      viewAll={{ to: '/tasks', label: 'View all your tasks' }}
    >
      {inbox.isLoading ? (
        <SectionSkeleton rows={2} label="your tasks" />
      ) : inbox.isError ? (
        <SectionError what="Your tasks" error={inbox.error} onRetry={() => void inbox.refetch()} />
      ) : items.length === 0 ? (
        <SectionEmpty icon={CircleCheck}>Nothing needs you.</SectionEmpty>
      ) : (
        <ul className="divide-y divide-border">
          {items.map((task) => {
            const approval = task.kind === 'approval';
            const Icon = approval ? ShieldCheck : UserRound;
            return (
              <li key={task.step_run_id}>
                <Link
                  to="/x/$exe"
                  params={{ exe: task.execution_id }}
                  search={{ step: task.step_run_id }}
                  className={cn(
                    rowLink,
                    'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-y-1 sm:grid-cols-[108px_minmax(0,1fr)_auto]',
                  )}
                >
                  <span
                    className={cn(
                      'inline-flex h-[22px] justify-self-start shrink-0 items-center gap-1 rounded px-2 text-xs font-medium',
                      approval
                        ? 'bg-status-waiting-bg text-status-waiting-fg'
                        : 'bg-status-running-bg text-status-running-fg',
                    )}
                  >
                    <Icon className="size-3" aria-hidden="true" />
                    {approval ? 'Approval' : 'Your step'}
                  </span>
                  <span className="grid min-w-0 flex-1 gap-0.5">
                    <span className="line-clamp-2 text-base font-medium text-fg">{task.title}</span>
                    <span className="line-clamp-2 text-xs text-fg-muted">
                      {approval ? 'Your approval' : 'Your task'} in{' '}
                      {task.execution_title || task.execution_id}
                      {identities.get(task.execution_id)?.summary
                        ? ` · ${identities.get(task.execution_id)?.summary}`
                        : ''}
                      {task.since_ms ? ` · waiting ${shortAge(now - task.since_ms)}` : ''}
                    </span>
                  </span>
                  <span
                    className={buttonVariants({
                      className: 'col-start-2 row-span-2 row-start-1 sm:col-start-3 sm:row-span-1',
                      variant: approval ? 'primary' : 'secondary',
                      size: 'sm',
                    })}
                  >
                    {approval ? 'Review' : 'Open'}
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

// ---- Running now

// UI-3: the badge moved to ui/status so the run graph shares it.
export { WaitBadge };

function runbookSlugs(rows: readonly RunbookRow[]) {
  return new Map(rows.map((row) => [row.runbook_id, row]));
}

function RunningNow({
  projectId,
  projectRef,
  now,
  runbooks,
}: {
  projectId: string;
  projectRef: string;
  now: number;
  runbooks: RunbookRow[];
}) {
  const runs = useRunsWithStatus(projectId, OPEN_STATUSES);
  const items = runs.data?.items ?? [];
  const documents = useRunDocuments(items.map((run) => run.id));
  const names = useDirectoryNames();
  const byId = runbookSlugs(runbooks);
  const more = Boolean(runs.data?.next_cursor);
  return (
    <Section
      id="running"
      title="Running now"
      icon={Play}
      count={runs.data ? `${items.length}${more ? '+' : ''}` : undefined}
      viewAll={{
        to: `/p/${projectRef}/executions`,
        search: { status: OPEN_STATUSES.join(',') },
        label: 'View all open runs',
      }}
    >
      {runs.isLoading ? (
        <SectionSkeleton label="open runs" />
      ) : runs.isError ? (
        <SectionError what="Open runs" error={runs.error} onRetry={() => void runs.refetch()} />
      ) : items.length === 0 ? (
        <SectionEmpty icon={CircleDashed}>Nothing is running.</SectionEmpty>
      ) : (
        <table
          role="table"
          className="w-full table-fixed text-left text-base tabular-nums max-md:stacked-table"
          aria-label="Running now"
        >
          <thead
            role="rowgroup"
            className="text-xs text-fg-muted [&_th]:px-4 [&_th]:py-[11px] [&_th]:font-medium"
          >
            <tr role="row">
              <th role="columnheader" scope="col">
                Run
              </th>
              <th role="columnheader" scope="col" className="w-[22%]">
                Runbook
              </th>
              <th role="columnheader" scope="col" className="w-36">
                Progress
              </th>
              <th role="columnheader" scope="col" className="w-32">
                Status
              </th>
              <th role="columnheader" scope="col" className="w-24 text-right">
                Time
              </th>
            </tr>
          </thead>
          <tbody
            role="rowgroup"
            className="block divide-y divide-border md:table-row-group md:border-t md:border-border"
          >
            {items.map((run, index) => {
              const document = documents[index]?.data;
              const waits = document ? waitingOn(document, names, 3, now) : [];
              const runbook = byId.get(run.runbook_id);
              const since = document?.header.started_at_ms ?? run.created_at_ms;
              const summary = document && dataSummary(document.header.inputs, run.title);
              return (
                <tr
                  role="row"
                  key={run.id}
                  className="hover:bg-hover md:[&_td]:px-4 md:[&_td]:py-[11px]"
                >
                  <td role="cell" className="min-w-0">
                    <Link
                      to="/x/$exe"
                      params={{ exe: run.id }}
                      className="line-clamp-2 w-fit font-medium hover:underline"
                    >
                      {run.title}
                    </Link>
                    {summary && (
                      <span className="block truncate text-xs text-fg-muted">{summary}</span>
                    )}
                    {waits.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1">
                        {waits.map((wait) => (
                          <WaitBadge key={`${wait.kind}:${wait.label}`} {...wait} />
                        ))}
                      </div>
                    )}
                  </td>
                  <td
                    role="cell"
                    data-label="Runbook"
                    data-wide=""
                    className="text-sm text-fg-muted"
                  >
                    <span
                      className="line-clamp-2"
                      title={runbook ? displayTitle(runbook) : run.runbook_id}
                    >
                      {runbook ? displayTitle(runbook) : run.runbook_id}
                    </span>
                  </td>
                  <td role="cell" data-label="Progress" data-wide="">
                    {document ? (
                      <RunProgress header={document.header} />
                    ) : documents[index]?.isLoading ? (
                      <Skeleton className="h-4 w-24" />
                    ) : null}
                  </td>
                  <td role="cell" data-label="Status">
                    <StatusPill status={run.status} />
                  </td>
                  <td
                    role="cell"
                    data-label="Time"
                    className="text-right text-sm text-fg-muted"
                    title="Elapsed"
                  >
                    {elapsed(now - since)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </Section>
  );
}

// ---- Failed or needs attention

function Failed({
  projectId,
  projectRef,
  now,
  runbooks,
}: {
  projectId: string;
  projectRef: string;
  now: number;
  runbooks: ReturnType<typeof useRunbooks>;
}) {
  // The count covers the weekly runs. The catalog can also flag older failures.
  const fromMs = useMemo(() => windowStart(now, HOME_WINDOW_DAYS), [now]);
  const runs = useRunsWithStatus(projectId, ['failed'], fromMs);
  const items = runs.data?.items ?? [];
  const documents = useRunDocuments(items.map((run) => run.id));
  const rows = runbooks.data as RunbookRow[] | undefined;
  const shown = new Set(items.map((run) => run.runbook_id));
  const failing = (rows ?? [])
    .filter((row) => runHealth(row) === 'failing' && !shown.has(row.runbook_id))
    .slice(0, 3);
  const quiet = quietFailedNote({
    rows,
    isError: runbooks.isError,
  });
  return (
    <Section
      id="failed"
      title="Failed this week"
      count={runs.data ? `${items.length}${runs.data.next_cursor ? '+' : ''}` : undefined}
      icon={XCircle}
      note={`Runs started in the last ${HOME_WINDOW_DAYS} days that failed, and runbooks whose last run failed.`}
      viewAll={{
        to: `/p/${projectRef}/executions`,
        search: { status: 'failed' },
        label: 'View all failed runs',
      }}
    >
      {runs.isLoading ? (
        <SectionSkeleton rows={2} label="failed runs" />
      ) : runs.isError ? (
        <SectionError what="Failed runs" error={runs.error} onRetry={() => void runs.refetch()} />
      ) : items.length === 0 && failing.length === 0 ? (
        <SectionEmpty icon={CheckCircle2} tone={quiet === ALL_PASSED_NOTE ? 'ok' : 'neutral'}>
          No failed runs in the last {HOME_WINDOW_DAYS} days.{quiet ? ` ${quiet}` : ''}
        </SectionEmpty>
      ) : (
        <>
          {items.length > 0 && (
            <ul className="divide-y divide-border">
              {items.map((run, index) => (
                <FailedRunRow
                  key={run.id}
                  run={run}
                  document={documents[index]?.data}
                  loading={documents[index]?.isLoading ?? false}
                  now={now}
                />
              ))}
            </ul>
          )}
          {failing.length > 0 && (
            <>
              <h3 className="bg-surface-raised px-4 py-2 text-xs font-medium text-fg-muted">
                Other failing runbooks
              </h3>
              <ul className="divide-y divide-border">
                {failing.map((row) => (
                  <li key={row.runbook_id}>
                    <Link
                      to="/p/$project/runbooks/$rb"
                      params={{ project: projectRef, rb: row.runbook_id }}
                      className={cn(rowLink, 'items-center')}
                    >
                      <XCircle className="size-4 shrink-0 text-danger-text" aria-hidden="true" />
                      <span className="grid min-w-0 flex-1 gap-0.5">
                        <span className="truncate text-base font-medium text-fg">
                          {displayTitle(row)}
                        </span>
                        <span className="text-xs text-fg-muted">Its last run failed</span>
                      </span>
                      {row.last_run && (
                        <span className="shrink-0 text-xs text-fg-muted tabular-nums">
                          {ago(now - (row.last_run.completed_at_ms ?? row.last_run.created_at_ms))}
                        </span>
                      )}
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </Section>
  );
}

function failedSummaryPreview(text: string): string {
  const maxLength = 300;
  const lines = text.slice(0, maxLength).split(/\r\n?|\n/, 3);
  const preview = lines.slice(0, 2).join('\n');
  return text.length > maxLength || lines.length > 2 ? `${preview.trimEnd()}…` : preview;
}

function FailedRunRow({
  run,
  document,
  loading,
  now,
}: {
  run: RunEntry;
  document: RunDocument | undefined;
  loading: boolean;
  now: number;
}) {
  const step = document ? failingStep(document) : null;
  return (
    <li>
      <Link to="/x/$exe" params={{ exe: run.id }} search={{ step: step?.id }} className={rowLink}>
        <XCircle className="mt-0.5 size-4 shrink-0 text-danger-text" aria-hidden="true" />
        <div className="grid min-w-0 flex-1 gap-0.5">
          <span className="truncate text-base font-medium text-fg">{run.title}</span>
          {step ? (
            <div className="min-w-0 text-xs text-fg-muted">
              <span className="text-fg">Failed at {step.title}</span>
              {step.summary ? (
                <RunMarkdown
                  text={failedSummaryPreview(step.summary)}
                  className="line-clamp-2"
                  insideLink
                />
              ) : null}
            </div>
          ) : loading ? (
            <Skeleton className="h-3.5 w-48" />
          ) : (
            <span className="text-xs text-fg-muted">The run failed.</span>
          )}
        </div>
        <span className="shrink-0 text-xs text-fg-muted tabular-nums">
          {ago(now - (run.completed_at_ms ?? run.created_at_ms))}
        </span>
      </Link>
    </li>
  );
}

// ---- Health at a glance

function Stat({ label, value, dot }: { label: string; value: ReactNode; dot: string }) {
  return (
    <div className="grid gap-1.5 rounded-md px-3 py-2.5">
      <span className="tabular-nums text-lg leading-none font-medium text-fg">{value}</span>
      <span className="flex items-center gap-1.5 text-xs text-fg-muted">
        <span className={cn('size-1.5 rounded-full', dot)} aria-hidden="true" />
        {label}
      </span>
    </div>
  );
}

function Health({
  projectId,
  projectRef,
  now,
  runbooks,
}: {
  projectId: string;
  projectRef: string;
  now: number;
  runbooks: ReturnType<typeof useRunbooks>;
}) {
  const fromMs = useMemo(() => windowStart(now, HOME_WINDOW_DAYS), [now]);
  const recent = useRecentRuns(projectId, fromMs);
  const rows = (runbooks.data ?? []) as RunbookRow[];
  const counts = healthCounts(rows);
  const withRuns = hasRunData(rows);
  return (
    <Section
      id="health"
      title="Health at a glance"
      icon={CircleCheck}
      viewAll={{ to: `/p/${projectRef}/runbooks`, label: 'View all runbooks' }}
    >
      <div className="grid gap-1 p-2">
        {runbooks.isLoading ? (
          <Skeleton className="m-2 h-14" />
        ) : runbooks.isError ? (
          <SectionError
            what="Runbooks"
            error={runbooks.error}
            onRetry={() => void runbooks.refetch()}
          />
        ) : withRuns || rows.length === 0 ? (
          <div role="group" className="grid grid-cols-3" aria-label="Runbooks by their last run">
            <Stat label="Passing" value={counts.passing} dot="bg-mint" />
            <Stat label="Failing" value={counts.failing} dot="bg-danger" />
            <Stat label="Never run" value={counts.never} dot="bg-border-strong" />
          </div>
        ) : (
          <p className="px-3 py-2 text-xs text-fg-muted">
            Your access shows runbooks but not their runs.
          </p>
        )}
        <div className="mx-2 border-t border-border" />
        <TodayRuns recent={recent} now={now} />
      </div>
    </Section>
  );
}

function TodayRuns({ recent, now }: { recent: ReturnType<typeof useRecentRuns>; now: number }) {
  if (recent.isLoading) return <Skeleton className="m-2 h-14" />;
  if (recent.isError)
    return (
      <SectionError
        what="Today's runs"
        error={recent.error}
        onRetry={() => void recent.refetch()}
      />
    );
  const data = recent.data as RecentRuns;
  const today = todayRuns(data, now);
  const more = today.capped ? '+' : '';
  return (
    <div className="grid gap-2 px-3 py-2.5">
      <div className="flex items-end justify-between gap-3">
        <div className="grid gap-1">
          <span className="text-xs font-medium text-fg-muted">Runs today</span>
          <span
            className="tabular-nums text-lg leading-none font-medium text-fg"
            title={
              today.capped
                ? 'More runs started today than one read covers; these are the newest.'
                : undefined
            }
          >
            {today.started}
            {more}
          </span>
        </div>
      </div>
      <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-fg-muted">
        <span>
          <span className="font-medium text-mint-text">
            {today.succeeded}
            {more}
          </span>{' '}
          succeeded
        </span>
        <span>
          <span className="font-medium text-danger-text">
            {today.failed}
            {more}
          </span>{' '}
          failed
        </span>
        <span>
          <span className="font-medium text-fg">
            {today.open}
            {more}
          </span>{' '}
          open
        </span>
      </p>
    </div>
  );
}

// ---- Recent activity

function Activity({
  projectId,
  projectRef,
  now,
}: {
  projectId: string;
  projectRef: string;
  now: number;
}) {
  const fromMs = useMemo(() => windowStart(now, HOME_WINDOW_DAYS), [now]);
  const recent = useRecentRuns(projectId, fromMs);
  const names = useDirectoryNames();
  const items = recent.data ? runActivity(recent.data.entries, 8) : [];
  return (
    <Section
      id="activity"
      title="Recent activity"
      icon={Clock3}
      viewAll={{ to: `/p/${projectRef}/executions`, label: 'View all runs' }}
    >
      {recent.isLoading ? (
        <SectionSkeleton rows={4} label="recent activity" />
      ) : recent.isError ? (
        <SectionError
          what="Recent activity"
          error={recent.error}
          onRetry={() => void recent.refetch()}
        />
      ) : items.length === 0 ? (
        <SectionEmpty icon={CircleDashed}>
          No runs in the last {HOME_WINDOW_DAYS} days.
        </SectionEmpty>
      ) : (
        <ol className="divide-y divide-border">
          {items.map((item) => {
            const actor = principalActor(item.run.created_by, names.nameOf);
            const finished = item.kind === 'finished';
            const ok = item.run.status === 'succeeded';
            const Icon = !finished ? Play : ok ? CheckCircle2 : XCircle;
            return (
              <li key={item.key}>
                <Link to="/x/$exe" params={{ exe: item.run.id }} className={cn(rowLink, 'py-2.5')}>
                  <Icon
                    className={cn(
                      'mt-0.5 size-3.5 shrink-0',
                      !finished ? 'text-accent' : ok ? 'text-mint-text' : 'text-fg-muted',
                      finished && item.run.status === 'failed' && 'text-danger-text',
                    )}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 text-xs break-words text-fg-muted">
                    {finished ? (
                      <>
                        <span className="font-medium text-fg">{item.run.title}</span>{' '}
                        {item.run.status === 'succeeded'
                          ? 'succeeded'
                          : item.run.status === 'failed'
                            ? 'failed'
                            : item.run.status}
                      </>
                    ) : (
                      <>
                        <ActorName kind={actor.kind} label={actor.label} /> started{' '}
                        <span className="font-medium text-fg">{item.run.title}</span>
                      </>
                    )}
                  </span>
                  <span className="shrink-0 text-xs text-fg-muted tabular-nums">
                    {shortAge(now - item.atMs)}
                  </span>
                </Link>
              </li>
            );
          })}
        </ol>
      )}
    </Section>
  );
}

function ActorName({ kind, label }: { kind: string; label: string }) {
  const Icon =
    kind === 'person' ? UserRound : kind === 'agent' || kind === 'service' ? Bot : Terminal;
  return (
    // Inline, not flex: in a sentence a flex box sits on its icon's edge and
    // lifts the name off the line the rest of the text shares.
    <span className="font-medium text-fg">
      <Icon
        className="mr-1 inline-block size-3 align-[-0.125em] text-fg-muted"
        aria-hidden="true"
      />
      {label}
    </span>
  );
}

// ---- Getting started (a project with no runbooks)

function GettingStarted({
  projectRef,
  canWrite,
  onCreate,
}: {
  projectRef: string;
  canWrite: boolean;
  onCreate(): void;
}) {
  const steps: { title: string; body: ReactNode; action?: ReactNode }[] = [
    {
      title: 'Create or import a runbook',
      body: 'Start from a short form or paste YAML; or push a file with the CLI.',
      action: canWrite ? (
        <Button size="sm" onClick={onCreate}>
          New runbook
        </Button>
      ) : (
        <Link
          to="/p/$project/runbooks"
          params={{ project: projectRef }}
          className="text-xs font-medium text-accent hover:underline"
        >
          Open Runbooks
        </Link>
      ),
    },
    {
      title: 'Connect an agent',
      body: (
        <>
          Give your agent the skill with <Code>{AGENT_SKILL_COMMAND}</Code>, or connect its MCP
          client with <Code>runbook mcp serve</Code>.
        </>
      ),
      action: (
        <CopyCommandButton size="sm" text={AGENT_SKILL_COMMAND} what="Agent setup command">
          Copy command
        </CopyCommandButton>
      ),
    },
    {
      title: 'Start a first run',
      body: 'Publish the runbook, then start it from its page or with runbook run.',
      action: (
        <Link
          to="/p/$project/runbooks"
          params={{ project: projectRef }}
          className="text-xs font-medium text-accent hover:underline"
        >
          Open Runbooks
        </Link>
      ),
    },
    {
      title: 'Invite a teammate',
      body: 'Add people to this project and choose their role.',
      action: (
        <Link
          to="/p/$project/settings"
          params={{ project: projectRef }}
          className="text-xs font-medium text-accent hover:underline"
        >
          Project members
        </Link>
      ),
    },
  ];
  return (
    <section
      aria-labelledby="home-getting-started"
      data-slot="home-getting-started"
      className="grid gap-3"
    >
      <div>
        <h2 id="home-getting-started" className="text-sm font-semibold text-fg">
          Get this project going
        </h2>
        <p className="mt-1 text-sm text-fg-muted">
          Four steps from an empty project to runs your agents and team share.
        </p>
      </div>
      <Card>
        <ol className="divide-y divide-border">
          {steps.map((step, index) => (
            <li
              key={step.title}
              className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center"
            >
              <span
                aria-hidden="true"
                className="flex size-7 shrink-0 items-center justify-center rounded-full border border-border-strong font-mono text-xs text-fg-muted"
              >
                {index + 1}
              </span>
              <span className="grid min-w-0 flex-1 gap-0.5">
                <span className="text-sm font-medium text-fg">{step.title}</span>
                <span className="text-xs leading-relaxed text-fg-muted">{step.body}</span>
              </span>
              {step.action ? <span className="shrink-0">{step.action}</span> : null}
            </li>
          ))}
        </ol>
      </Card>
    </section>
  );
}

function Code({ children }: { children: ReactNode }) {
  return (
    <code className="rounded border border-border bg-surface-raised px-1 py-0.5 font-mono text-[11px] text-fg">
      {children}
    </code>
  );
}
