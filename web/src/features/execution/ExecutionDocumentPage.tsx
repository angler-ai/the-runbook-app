import { Comments } from './Comments';
import { Reassign } from './Reassign';
import { ContinueDialog, Continuations } from './ContinueDialog';
// The run page at /x/$exe. UI-3: a header (what ran, how it is going,
// who started it, its inputs, its actions) over three views in `?view=`:
// Graph (default, the runbook's graph with the run's state over it),
// Document (the run as a page) and Steps (M2's step rail and sections with
// lazy logs and inline actions). One live stream refreshes all three.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { runbookQueryOptions } from '../editor/hooks';
import { RerunDialog } from './RerunDialog';
import { CircleX, Download, Radio } from 'lucide-react';
import { ApiError, api } from '../../api/client';
import { useExecutionDocument, useMe, useMeta } from '../../api/hooks';
import { ConfirmDialog } from '../../ui/actions';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../ui/primitives/dropdown-menu';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../../ui/primitives/tabs';
import {
  isContainerSection,
  sectionDisplayStatus,
  StepRail,
  StepSection,
  stepHeadingId,
  UndeliveredNotice,
} from '../../ui/execution';
import { StepOutputDisclosures } from '../../ui/execution/StepOutputs';
import { EmptyState, ErrorState, FramedCard, Skeleton, SplitPane } from '../../ui/layout';
import { Button } from '../../ui/primitives/button';
import {
  capabilities,
  CONTROL_SCOPE_HINT,
  controlError as controlErrorText,
  friendlyError,
  isEligibleToDecide,
} from './gating';
import {
  downloadReport,
  useExecutionControl,
  useMyProjectRole,
  useClaimStep,
  useSignal,
  useStepLogs,
} from './hooks';
import { statusWords, useStatusAnnouncements } from './announce';
import { useLiveExecution } from './live';
import { EvidenceList } from './evidence/EvidenceViewer';
import { StepDrafts } from './StepDrafts';
import { StepActions } from './StepActions';
import { tabClaims } from './session';
import { RunnerStep } from './RunnerStep';
import { StepAssignment } from './StepAssignment';
import { useDirectoryNames, type DirectoryNames } from '../context/names';
import { useOrgContext } from '../context/OrgContext';
import type { CompilerBackend } from '../compile/useCompiler';
import { RunHeader, RunDetails, RunNotices, stoppedBecause } from './RunHeader';
import { RunGraphView, useRunOutline } from './RunGraphView';
import { RunDocumentView } from './RunDocumentView';
import { RunChecklistView } from './RunChecklistView';
import { RUN_VIEW_LABELS, RUN_VIEWS, type RunView } from './views';
import { failingStep } from '../home/model';
import { StepLanding } from './StepLanding';
import { flattenRunSteps, hasEnded, indexRecords, resolveRunSteps } from './overlay';
import { StatusPill } from '../../ui/status';
import { SummarizeButton, SummaryCard } from '../summaries/Summary';
import { useSummary } from '../summaries/useSummary';

const APP_TITLE = 'The Runbook';

/** Focus a step's heading (its section's focus target), without a second scroll. */
export function focusStep(stepRunId: string) {
  document.getElementById(stepHeadingId(stepRunId))?.focus({ preventScroll: true });
}
const ACTIVE_STEP = new Set(['ready', 'claimed', 'waiting']);
/** Steps whose log may still grow. */
const LOG_ACTIVE = new Set(['claimed', 'waiting']);

/** Save the run's JSON document (the report the Markdown export renders). */
async function downloadJson(executionId: string, title: string): Promise<void> {
  const { data } = await api.GET('/v1/executions/{exe}/report', {
    params: { path: { exe: executionId } },
  });
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${title.replace(/[^a-z0-9-_]+/gi, '-').toLowerCase() || executionId}.json`;
    anchor.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}

function SectionWithLogs({
  projectId,
  traceProject,
  executionId,
  section,
  step,
  me,
  caps,
  index,
  isCurrent,
  documentAt,
  names,
  runPaused,
}: {
  projectId?: string | null;
  traceProject?: string | null;
  executionId: string;
  section: Parameters<typeof StepSection>[0]['section'];
  step: Parameters<typeof StepActions>[0]['step'];
  me: Parameters<typeof StepActions>[0]['me'];
  caps: Parameters<typeof StepActions>[0]['capabilities'];
  index: number;
  isCurrent: boolean;
  documentAt: number;
  names: DirectoryNames;
  runPaused: boolean;
}) {
  const [wantLogs, setWantLogs] = useState(false);
  // While this tab's claim form shows, its checklist is the one to use:
  // the section's read-only copy would list every item twice (#6).
  const [formShown, setFormShown] = useState(false);
  const logs = useStepLogs(section.step_run_id, wantLogs);
  const lines = useMemo(
    () => (logs.data?.pages ?? []).flatMap((page) => page.lines.map((entry) => entry.line)),
    [logs.data],
  );
  const expired = logs.error instanceof ApiError && logs.error.status === 410;
  const logError =
    logs.error && !expired
      ? `The log could not be loaded${logs.error instanceof ApiError ? ` (${logs.error.code})` : ''}.`
      : null;

  // U17: an open log of a step that is still working (or just finished)
  // re-reads its pages whenever a live event refreshes the document; log
  // reads sit outside the execution's query key, so nothing else would.
  const { refetch: refetchLogs } = logs;
  const lastStatus = useRef(section.status);
  useEffect(() => {
    const wasActive = LOG_ACTIVE.has(lastStatus.current);
    lastStatus.current = section.status;
    if (wantLogs && (wasActive || LOG_ACTIVE.has(section.status))) void refetchLogs();
    // Only a new document read should trigger this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documentAt]);
  return (
    <div>
      {section.copied_from ? (
        <a href={'/x/' + section.copied_from} className="text-accent">
          Copied from another run
        </a>
      ) : null}
      <StepSection
        section={section}
        evidence={
          <EvidenceList
            evidence={section.evidence}
            executionId={executionId}
            projectId={projectId}
          />
        }
        stepNumber={index + 1}
        isCurrent={isCurrent}
        checklist={formShown ? [] : (step?.checklist ?? [])}
        logLines={expired ? ['Log history has expired for this step.'] : lines}
        isLoadingLogs={logs.isLoading}
        logError={logError}
        hasMoreLogs={Boolean(logs.hasNextPage)}
        onExpandLogs={() => setWantLogs(true)}
        onLoadMoreLogs={() => void logs.fetchNextPage()}
        nameOf={names.nameOf}
        teamNameOf={names.teamName}
      />
      <Reassign
        key={section.step_run_id}
        section={section}
        executionId={executionId}
        teamName={names.teamName}
        nameOf={names.nameOf}
      />
      <StepAssignment section={section} nameOf={names.nameOf} teamName={names.teamName} />
      <RunnerStep step={step} project={projectId ?? undefined} traceProject={traceProject} />
      <StepActions
        executionId={executionId}
        section={section}
        step={step}
        me={me}
        capabilities={caps}
        documentAt={documentAt}
        names={names}
        onFormShownChange={setFormShown}
        runPaused={runPaused}
        strictNote={false}
        project={projectId ?? undefined}
      />
    </div>
  );
}

export interface ExecutionDocumentPageProps {
  deepLinkedStep?: string;
  executionId: string;
  /** UI-3: the view shown (`?view=`); Graph by default. */
  view?: RunView;
  onViewChange?: (view: RunView) => void;
  /** Test seam: the browser compiler (the worker by default). */
  compiler?: CompilerBackend;
}

export function ExecutionDocumentPage(props: ExecutionDocumentPageProps) {
  return <RunPage key={props.executionId} {...props} />;
}
function RunPage({
  executionId,
  view: viewProp,
  onViewChange,
  compiler,
  deepLinkedStep,
}: ExecutionDocumentPageProps) {
  const [ownView, setOwnView] = useState<RunView>(viewProp ?? 'graph');
  const documentQuery = useExecutionDocument(executionId);
  const doc = documentQuery.data;
  // Sealed drafts have no published version to fetch a graph from.
  const sealed = doc?.header.test_root_id && doc.header.runbook_version == null;
  const requestedView = viewProp ?? ownView;
  const view = sealed && requestedView === 'graph' ? 'steps' : requestedView;
  const setView = (next: RunView) => {
    setOwnView(next);
    onViewChange?.(next);
  };
  const me = useMe();
  const names = useDirectoryNames();
  const { projects } = useOrgContext();

  const terminal = doc ? hasEnded(doc.header) : false;
  const live = useLiveExecution(executionId, Boolean(doc) && !terminal);
  // The event stream closes at completion. Allow the delivery receipt to arrive.
  const waitingForReply =
    terminal && doc?.header.created_by?.startsWith('slack:') && !doc.header.slack_reply_url;
  const { refetch } = documentQuery;
  useEffect(() => {
    if (!waitingForReply) return;
    const timers = [2000, 6000, 15000].map((ms) => window.setTimeout(() => void refetch(), ms));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [executionId, waitingForReply, refetch]);
  const control = useExecutionControl(executionId);
  const summary = useSummary({ kind: 'run', id: executionId });

  const projectRole = useMyProjectRole(doc?.header.project_id, me.data?.user?.id);
  const [selection, select] = useState<{ id: string; link?: string }>();
  const selected = selection?.link === deepLinkedStep ? selection?.id : undefined;
  const setSelected = (id: string) => select({ id, link: deepLinkedStep });
  const [request, setRequest] = useState(0);
  const goToStep = (id: string) => {
    setView('steps');
    select({ id });
    setRequest((n) => n + 1);
  };
  const [controlError, setControlError] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmSignal, setConfirmSignal] = useState<string | null>(null);
  const signal = useSignal(executionId);

  const currentStepId = useMemo(
    () =>
      // A container stays `ready` while its children run: the current step
      // is the open step inside it, not the container (walkthrough #4).
      doc?.sections.find(
        (section) => ACTIVE_STEP.has(section.status) && !isContainerSection(section),
      )?.step_run_id ?? null,
    [doc],
  );
  const linked = useMemo(() => {
    if (!doc || !deepLinkedStep) return;
    const records = indexRecords(doc);
    const exact = records.find((r) => r.section.step_run_id === deepLinkedStep);
    if (exact) return exact;
    const matches = records.filter((r) => r.path === deepLinkedStep || r.nodeId === deepLinkedStep);
    return matches.length === 1 ? matches[0] : undefined;
  }, [doc, deepLinkedStep]);
  const target = selected ?? linked?.section.step_run_id;
  const selectedStepId = target ?? currentStepId;
  const outline = useRunOutline(doc?.header, compiler);
  const tree = outline.kind === 'ready' ? outline.outline : null;
  useEffect(() => {
    if (selected && !request && view === 'steps')
      document.getElementById(selected)?.scrollIntoView?.({ block: 'start' });
  }, [selected, request, view]);

  const announcements = useStatusAnnouncements(doc);

  // WCAG 2.4.2: the tab names the run and its status.
  const runTitle = doc?.header.title;
  const runStatus = doc?.header.status;
  useEffect(() => {
    if (!runTitle || !runStatus) return undefined;
    const before = document.title;
    document.title = `${runTitle} (${statusWords(runStatus)}) · ${APP_TITLE}`;
    return () => {
      document.title = before;
    };
  }, [runTitle, runStatus]);

  // Hooks stay above the early returns below (rules of hooks).
  const meta = useMeta();
  const test = Boolean(doc?.header.test_root_id);
  const permissions = capabilities(me.data, projectRole);
  const runbook = useQuery({
    ...runbookQueryOptions(doc?.header.runbook_id ?? ''),
    enabled: (test || (terminal && permissions.canRerun)) && Boolean(doc?.header.runbook_id),
    staleTime: 60_000,
    retry: false,
  });
  // Both rerun and continuation create new runs. Keep controls for the
  // current run independent of the runbook's archive state.
  const archived = Boolean(runbook.data?.archived);
  const caps = archived || test ? { ...permissions, canRerun: false } : permissions;
  const claimStep = useClaimStep(executionId);
  // The first step that is the viewer's to act on now, if any.
  const yourTurn = (() => {
    if (!doc || !me.data?.user || doc.header.status === 'paused') return null;
    const byId = new Map(doc.header.steps.map((step) => [step.id, step]));
    const mine = (refs: { kind: string; reference: string }[] | undefined) =>
      (refs ?? []).some(
        (ref) =>
          (ref.kind === 'user' && ref.reference === me.data?.user?.id) ||
          (ref.kind === 'team' &&
            (me.data?.teams.some((t) => t.id === ref.reference || t.slug === ref.reference) ??
              false)),
      );
    for (const section of doc.sections) {
      if (isContainerSection(section)) continue;
      const step = byId.get(section.step_run_id);
      if (!step) continue;
      const heldByMe = Boolean(tabClaims.get(section.step_run_id));
      if (heldByMe) return { section, action: 'continue' as const };
      if (
        section.approval &&
        section.status === 'waiting' &&
        isEligibleToDecide(section.approval, me.data)
      ) {
        return { section, action: 'decide' as const };
      }
      if (
        section.status === 'ready' &&
        !section.approval &&
        caps.canAct &&
        (mine(step.assignees) || mine(step.eligible_recipients))
      ) {
        return { section, action: 'claim' as const };
      }
    }
    return null;
  })();

  if (documentQuery.isPending) {
    return (
      <div aria-busy="true" className="grid gap-3">
        <p role="status" className="sr-only">
          Loading execution…
        </p>
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-48 w-full" />
      </div>
    );
  }
  if (documentQuery.isError || !doc) {
    const error = documentQuery.error;
    const apiError = error instanceof ApiError ? error : null;
    return (
      <ErrorState
        title={
          apiError?.code === 'test.expired'
            ? 'Test expired'
            : apiError?.status === 410
              ? 'History expired'
              : 'Execution could not be loaded'
        }
        message={
          apiError?.code === 'test.expired'
            ? 'Tests are deleted after 7 days. Open the editor to test the current draft.'
            : apiError?.status === 410
              ? 'This run’s history has expired and can no longer be shown.'
              : 'The execution document could not be loaded.'
        }
        code={apiError?.code}
        requestId={apiError?.requestId ?? undefined}
        onRetry={() => void documentQuery.refetch()}
      />
    );
  }

  const header = doc.header;
  const projectSlug = projects.find((p) => p.id === header.project_id)?.slug;
  const stepsById = new Map(header.steps.map((step) => [step.id, step]));
  const showControlError = (error: unknown) =>
    setControlError(error instanceof ApiError ? friendlyError(error.code) : 'That action failed.');
  const showPatchError = (error: unknown) =>
    setControlError(
      error instanceof ApiError ? controlErrorText(error.code) : 'That action failed.',
    );

  // Signals the run waits on now (wait steps), once each.
  const signals = [
    ...new Set(
      header.steps
        .filter((step) => step.status === 'waiting' && step.wait?.signal)
        .map((step) => step.wait?.signal as string),
    ),
  ];

  const showContinue = header.status === 'failed' && doc.continuation_enabled === true;
  const controls = (
    <>
      <SummarizeButton state={summary} />
      {caps.canControl && (header.status === 'running' || header.status === 'waiting') ? (
        <Button
          variant="secondary"
          disabled={control.isPending}
          onClick={() => {
            setControlError(null);
            control.mutate('pause', { onError: showPatchError });
          }}
        >
          Pause
        </Button>
      ) : null}
      {caps.canControl && header.status === 'paused' ? (
        <Button
          variant="secondary"
          disabled={control.isPending}
          onClick={() => {
            setControlError(null);
            control.mutate('resume', { onError: showPatchError });
          }}
        >
          Resume
        </Button>
      ) : null}
      {caps.canControl && !terminal ? (
        <Button
          variant="secondary"
          disabled={control.isPending}
          onClick={() => setConfirmCancel(true)}
        >
          Cancel run
        </Button>
      ) : null}
      {caps.canAct && !terminal
        ? signals.map((name) => (
            <Button
              key={name}
              variant="secondary"
              disabled={signal.isPending}
              onClick={() => setConfirmSignal(name)}
            >
              <Radio className="size-3.5" aria-hidden="true" />
              Send {name}
            </Button>
          ))
        : null}
      {test &&
        meta.data?.capabilities.recovery &&
        !archived &&
        runbook.data?.origin === 'ui' &&
        projectSlug &&
        header.runbook_id &&
        (projectRole === 'admin' || projectRole === 'editor') &&
        me.data?.credential.scopes.includes('runbooks:write') && (
          <Button asChild>
            <a
              href={`/p/${encodeURIComponent(projectSlug)}/runbooks/${encodeURIComponent(header.runbook_id)}/editor#test-draft`}
            >
              Test again
            </a>
          </Button>
        )}
      {!test && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="secondary">
              <Download className="size-3.5" aria-hidden="true" />
              Export
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onSelect={() => {
                setControlError(null);
                downloadReport(executionId, header.title, 'markdown').catch(showControlError);
              }}
            >
              Markdown (.md)
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                setControlError(null);
                downloadReport(executionId, header.title, 'junit').catch(showControlError);
              }}
            >
              JUnit XML (.xml)
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                setControlError(null);
                downloadReport(executionId, header.title, 'pdf').catch(showControlError);
              }}
            >
              PDF (.pdf)
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                setControlError(null);
                downloadJson(executionId, header.title).catch(showControlError);
              }}
            >
              JSON (.json)
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {caps.canRerun && showContinue ? (
        <ContinueDialog
          terminalReason={header.terminal_reason}
          sections={doc.sections}
          key={'continue-' + executionId}
          id={executionId}
          project={projectSlug}
        />
      ) : null}
      {caps.canRerun && terminal ? (
        <RerunDialog secondary={showContinue} key={executionId} header={header} />
      ) : null}
      {!test && permissions.canRerun && terminal && archived ? (
        <span className="flex flex-wrap items-center gap-2 text-sm text-fg-muted">
          {showContinue ? <Button disabled>Continue</Button> : null}
          <Button variant={showContinue ? 'secondary' : 'primary'} disabled>
            Rerun
          </Button>
          This runbook is archived.
        </span>
      ) : null}
      {caps.controlNeedsScope && !terminal ? (
        <p className="basis-full text-xs text-fg-muted">{CONTROL_SCOPE_HINT}</p>
      ) : null}
      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        title="Cancel this run?"
        description="Cancelling stops the run and cannot be undone."
        confirmLabel="Cancel run"
        destructive
        onConfirm={() => {
          setControlError(null);
          control.mutate('cancel', { onError: showPatchError });
        }}
      />
      <ConfirmDialog
        open={confirmSignal !== null}
        onOpenChange={(open) => !open && setConfirmSignal(null)}
        title={`Send the signal ${confirmSignal ?? ''}?`}
        description="The run continues as if the event it waits for happened. This cannot be undone."
        confirmLabel="Send signal"
        onConfirm={() => {
          const name = confirmSignal;
          setConfirmSignal(null);
          if (!name) return;
          setControlError(null);
          signal.mutate({ name }, { onError: showControlError });
        }}
      />
    </>
  );

  // A call step's child runbook: the runbook page resolves a slug (UI-2).
  const callHref = projectSlug
    ? (slug: string) => `/p/${projectSlug}/runbooks/${encodeURIComponent(slug)}`
    : undefined;
  const failure = header.status === 'failed' ? failingStep(doc) : null;
  const failureIndex = failure
    ? doc.sections.findIndex((s) => s.path === failure.path && s.status === failure.status)
    : -1;
  const failedId = doc.sections[failureIndex]?.step_run_id;
  const terminalReason = stoppedBecause(header.terminal_reason);
  const reason = failure?.summary?.trim() || terminalReason || 'No reason recorded.';
  const topLevel = header.steps.filter((s) =>
    tree ? tree.steps.some((node) => node.id === s.path) : !s.path.includes('.'),
  );
  const skipped = topLevel.filter((s) => s.status === 'skipped').length;
  const cancelled = topLevel.filter((s) => s.status === 'cancelled').length;
  const renderSection = (section: (typeof doc.sections)[number], index: number) => (
    <SectionWithLogs
      projectId={doc.header.project_id}
      traceProject={doc.trace_project}
      key={section.step_run_id}
      executionId={executionId}
      section={section}
      step={stepsById.get(section.step_run_id)}
      me={me.data}
      caps={caps}
      index={index}
      isCurrent={section.step_run_id === currentStepId}
      documentAt={documentQuery.dataUpdatedAt}
      names={names}
      runPaused={header.status === 'paused'}
    />
  );
  const destination =
    target && (!selected || request)
      ? doc.sections.find((s) => s.step_run_id === target)
      : undefined;
  const loading = outline.kind === 'loading';
  // Radix mounts tab contents lazily. Look up the heading only once its
  // panel mounts, or a view change also renders the fallback form.
  const landing =
    destination && (view === 'steps' || !loading) && !me.isLoading ? (
      <StepLanding
        key={view + destination.step_run_id + request}
        id={destination.step_run_id}
        view={view}
        fallback={renderSection(destination, doc.sections.indexOf(destination))}
        actions={
          <StepActions
            executionId={executionId}
            section={destination}
            step={stepsById.get(destination.step_run_id)}
            me={me.data}
            capabilities={caps}
            names={names}
            documentAt={documentQuery.dataUpdatedAt}
            runPaused={header.status === 'paused'}
            project={header.project_id ?? undefined}
          />
        }
      />
    ) : null;
  // Outline-only rows have local anchors, never API actions or log requests.
  const rows =
    view === 'steps'
      ? flattenRunSteps(resolveRunSteps(tree, doc))
          .filter((item) => !item.empty)
          .map((item) => {
            const section = item.record?.section;
            return {
              step_run_id: section?.step_run_id ?? 'outline-' + item.path,
              path: item.path,
              title: item.title,
              status:
                section && section.status !== 'pending'
                  ? sectionDisplayStatus(section)
                  : item.status,
              verdict: section?.verdict,
              followup: section?.followup,
              needsAction: Boolean(
                section &&
                ACTIVE_STEP.has(section.status) &&
                !isContainerSection(section) &&
                item.record?.step,
              ),
              record: item.record,
            };
          })
      : [];
  const stepsView =
    rows.length === 0 || (header.status === 'queued' && !doc.sections.length) ? (
      // Nothing has run yet: say why instead of "Steps 0" over an empty
      // panel (walkthrough #8). A queued run waits for a concurrency slot.
      <EmptyState
        title={
          header.status === 'queued'
            ? 'Queued: waiting for a slot'
            : terminal
              ? 'No steps ran'
              : 'No steps yet'
        }
        description={
          header.status === 'queued'
            ? 'This run starts when a concurrency slot frees up. Its steps appear here as it runs.'
            : terminal
              ? undefined
              : 'Steps appear here as the run reaches them.'
        }
      />
    ) : (
      <FramedCard title="Steps" count={rows.length}>
        <SplitPane
          leftWidth="md:w-52"
          // Desktop: the rail pins below the sticky top bar (h-14) while the
          // document scrolls, and scrolls on its own when it is taller than
          // the window (walkthrough #3). The frame must not clip (overflow
          // hidden would make it the sticky pane's scroller), and the divider
          // moves to the document so it runs the full height.
          className="overflow-visible border-0"
          leftClassName="p-2 sm:p-2 md:sticky md:top-14 md:self-start md:border-r-0"
          rightClassName="p-4 sm:p-4 md:border-l md:border-border"
          left={
            <StepRail
              className="md:max-h-[calc(100dvh-8rem)]"
              steps={rows}
              selectedStepRunId={selectedStepId}
              onSelect={(id) => {
                setRequest(0);
                setSelected(id);
              }}
              nameOf={names.nameOf}
              teamNameOf={names.teamName}
              onActivate={focusStep}
            />
          }
          right={
            <div className="divide-y divide-border [&>div]:py-4 [&>div:first-child]:pt-0 [&>div:last-child]:pb-0">
              {rows.map(({ step_run_id: id, record, title, status }) =>
                record && record.section.status !== 'pending' ? (
                  renderSection(record.section, record.order)
                ) : (
                  <div
                    key={id}
                    id={id}
                    className="flex flex-wrap items-center gap-2 text-sm text-fg-muted"
                  >
                    <h3 id={stepHeadingId(id)} tabIndex={-1} className="wrap-anywhere">
                      {title}
                    </h3>
                    <StatusPill status={status} />
                  </div>
                ),
              )}
            </div>
          }
        />
      </FramedCard>
    );

  return (
    <div data-slot="run-page" className="min-w-0">
      <RunHeader header={header} live={live} terminal={terminal} actions={controls} />
      <Continuations runs={doc.continuations} />
      <SummaryCard state={summary} className="mb-5 print:hidden" />
      <Tabs value={view} onValueChange={(next) => setView(next as RunView)}>
        <TabsList aria-label="Run views" className="print:hidden">
          {RUN_VIEWS.filter((value) => !sealed || value !== 'graph').map((value) => (
            <TabsTrigger key={value} value={value}>
              {RUN_VIEW_LABELS[value]}
            </TabsTrigger>
          ))}
        </TabsList>

        <div className="mt-5 grid min-w-0 grid-cols-[minmax(0,1fr)] gap-5 xl:grid-cols-[minmax(0,1fr)_292px] print:grid-cols-1">
          <div className="min-w-0 space-y-[18px] wrap-anywhere">
            {header.status === 'failed' ? (
              <FramedCard
                title={
                  failure && failedId
                    ? `Stopped at step ${failureIndex + 1}, ${failure.title}`
                    : 'Run failed'
                }
                icon={<CircleX className="text-danger-text" />}
                bodyClassName="px-4 py-[18px]"
              >
                <p
                  data-testid={reason === terminalReason ? 'terminal-reason' : undefined}
                  className="text-[16px] font-medium leading-6"
                >
                  {reason === terminalReason ? 'Stopped: ' : null}
                  {reason}
                </p>
                {terminalReason && reason !== terminalReason ? (
                  <p className="mt-1 text-sm text-fg-muted" data-testid="terminal-reason">
                    Stopped: {terminalReason}
                  </p>
                ) : null}
                {failure && failedId ? (
                  <div className="mt-2 flex min-h-11 items-center text-sm font-medium sm:min-h-0">
                    <a
                      aria-label={`Failed at ${failure.title}: ${reason}`}
                      className="inline-flex min-h-11 items-center text-accent hover:underline sm:min-h-0"
                      href={`?view=${view}&step=${encodeURIComponent(failedId)}`}
                      onClick={(event) => {
                        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
                          return;
                        event.preventDefault();
                        setSelected(failedId);
                        setRequest((n) => n + 1);
                      }}
                    >
                      View step
                    </a>
                  </div>
                ) : null}
              </FramedCard>
            ) : null}
            <RunNotices header={header} />
            {doc.slack_feedback && (
              <p className="text-sm">
                Slack feedback · {doc.slack_feedback.up} helpful · {doc.slack_feedback.down}{' '}
                unhelpful
              </p>
            )}
            {/* Live changes, read out politely and in batches (U11). */}
            <div role="log" aria-live="polite" aria-label="Run updates" className="sr-only">
              {announcements.map((entry) => (
                <p key={entry.id}>{entry.text}</p>
              ))}
            </div>
            {controlError ? <p role="alert">{controlError}</p> : null}
            <div className="min-w-0 wrap-anywhere empty:hidden">
              <UndeliveredNotice
                notifications={header.notifications_not_delivered}
                compact
                dismissKey={executionId}
              />
            </div>
            {header.status === 'queued' ? (
              <p
                role="note"
                className="rounded-md border border-border bg-surface-raised px-3 py-2 text-sm text-fg-muted"
              >
                Queued: this run starts when a concurrency slot frees up.
              </p>
            ) : null}
            {yourTurn ? (
              <section
                aria-label="Your turn"
                className="flex flex-wrap items-center gap-3 rounded-md border border-accent bg-accent-subtle px-3 py-2"
              >
                <p className="min-w-0 flex-1 text-sm">
                  <strong className="font-medium">{yourTurn.section.title}</strong>{' '}
                  {yourTurn.action === 'continue' ? 'is yours to finish.' : 'is waiting for you.'}
                </p>
                {yourTurn.action === 'claim' ? (
                  <Button
                    disabled={claimStep.isPending}
                    onClick={() => {
                      claimStep.mutate(
                        { stepRunId: yourTurn.section.step_run_id },
                        {
                          onSuccess: () => {
                            goToStep(yourTurn.section.step_run_id);
                          },
                          onError: (error) =>
                            setControlError(
                              error instanceof ApiError
                                ? friendlyError(error.code)
                                : 'That claim failed.',
                            ),
                        },
                      );
                    }}
                  >
                    {claimStep.isPending ? 'Claiming…' : 'Claim'}
                  </Button>
                ) : (
                  <Button
                    onClick={() => {
                      goToStep(yourTurn.section.step_run_id);
                    }}
                  >
                    {yourTurn.action === 'decide' ? 'Review the approval' : 'Go to the step'}
                  </Button>
                )}
              </section>
            ) : null}
            <StepDrafts
              key={executionId + ':' + me.data?.user?.id}
              doc={doc}
              me={me.data}
              documentAt={documentQuery.dataUpdatedAt}
              active={!terminal && caps.canAct}
            >
              <StepOutputDisclosures key={executionId}>
                <TabsContent className="pt-0" value="graph">
                  <RunGraphView
                    executionId={executionId}
                    doc={doc}
                    me={me.data}
                    caps={caps}
                    documentAt={documentQuery.dataUpdatedAt}
                    names={names}
                    state={outline}
                    key={destination?.step_run_id + ':' + request}
                    initialRecord={
                      destination
                        ? indexRecords(doc).find((r) => r.section === destination)
                        : undefined
                    }
                    {...(projectSlug ? { projectSlug } : {})}
                    {...(callHref ? { callHref } : {})}
                    onShowDocument={() => setView('document')}
                  />
                  {view === 'graph' ? landing : null}
                </TabsContent>
                <TabsContent className="pt-0" value="document">
                  {loading ? (
                    <Skeleton className="h-[60vh]" />
                  ) : (
                    <RunDocumentView
                      doc={doc}
                      outline={tree}
                      names={names}
                      documentAt={documentQuery.dataUpdatedAt}
                    />
                  )}
                  {view === 'document' ? landing : null}
                </TabsContent>
                <TabsContent className="pt-0" value="steps">
                  {stepsView}
                  {view === 'steps' ? landing : null}
                </TabsContent>
                <TabsContent className="pt-0" value="checklist">
                  {loading ? (
                    <Skeleton className="h-[60vh]" />
                  ) : (
                    <RunChecklistView
                      doc={doc}
                      outline={tree}
                      names={names}
                      documentAt={documentQuery.dataUpdatedAt}
                      executionId={executionId}
                      me={me.data}
                      capabilities={caps}
                      runPaused={header.status === 'paused'}
                      skipped={skipped}
                      cancelled={cancelled}
                    />
                  )}
                  {view === 'checklist' ? landing : null}
                </TabsContent>
              </StepOutputDisclosures>
            </StepDrafts>
          </div>
          <div className="min-w-0 space-y-[18px] print:order-first">
            <RunDetails
              outputs={doc.outputs}
              header={header}
              names={names}
              terminal={terminal}
              skipped={skipped}
            />
            <Comments
              key={executionId}
              exe={executionId}
              user={me.data?.user?.id}
              agent={me.data?.credential.actor_kind === 'agent'}
            />
          </div>
        </div>
      </Tabs>
    </div>
  );
}
