import { ApiError } from '../../api/client';
import { useExecutionDocument, useMe } from '../../api/hooks';
import { ApprovalPanel } from '../../ui/actions/ApprovalPanel';
import { Button } from '../../ui/primitives/button';
import { useDirectoryNames } from '../context/names';
import { friendlyError, isApprovalOpen, isEligibleToDecide } from '../execution/gating';
import { useDecide, useMyProjectRole } from '../execution/hooks';
import { ProposalDetail } from '../functions/PublishProposalsPage';
import { Review } from '../git/GitReviewPage';
import { Proposals } from '../agents/Proposals';
import { useRunnerStatus } from '../runner/api';
import { safeUrl } from './AssistantMarkdown';
import type { Approval } from './types';

function Step({ execution, id }: { execution: string; id: string }) {
  const me = useMe().data;
  const names = useDirectoryNames();
  const doc = useExecutionDocument(execution);
  const vote = useDecide(execution);
  const step = doc.data?.sections.find((s) => s.step_run_id === id);
  const approval = step?.approval;
  if (doc.isPending) return <p role="status">Loading approval…</p>;
  if (!step || !approval || doc.isError || !doc.data)
    return <p>Approval unavailable. Check the run for the current approvers.</p>;
  const eligible = isEligibleToDecide(approval, me);
  const work = doc.data.sections.filter((s) => s.step_run_id !== id && s.completed_at_ms != null);
  const incomplete =
    work.some((s) => s.evidence.length || s.logs.next_cursor || s.amended || s.stale) ||
    !!approval.decision_lease;
  const disabled =
    !eligible ||
    vote.isPending ||
    vote.isSuccess ||
    doc.isFetching ||
    incomplete ||
    doc.data.header.status === 'paused';
  return (
    <>
      <div>
        <p className="text-xs text-fg-muted">{doc.data.header.title}</p>
        <h3 className="mt-1 font-semibold">{step.title}</h3>
      </div>
      {work.length > 0 && (
        <details>
          <summary>Completed steps ({work.length})</summary>
          {work.map((s) => (
            <div key={s.step_run_id} className="mt-2">
              <strong>{s.title}</strong> · {s.status}
              <p>{s.summary}</p>
              {s.verdict && <p>Verdict · {s.verdict}</p>}
              {Object.keys(s.outputs).length > 0 && (
                <pre className="max-h-48 whitespace-pre-wrap text-xs">
                  {JSON.stringify(s.outputs, null, 2)}
                </pre>
              )}
            </div>
          ))}
        </details>
      )}
      {incomplete && isApprovalOpen(approval) && (
        <p>This card omits supporting details. Review the full run before deciding.</p>
      )}
      <ApprovalPanel
        className="gap-3 border-0 p-0"
        approval={approval}
        nameOf={names.nameOf}
        teamName={names.teamName}
        disabled={disabled}
        notice={
          isApprovalOpen(approval) && !eligible
            ? 'Only an eligible reviewer listed above who has not voted or contributed can decide.'
            : undefined
        }
        onDecide={(option, comment) => {
          if (!disabled) vote.mutate({ stepRunId: id, option, comment });
        }}
      />
      {vote.isSuccess && <p role="status">Vote recorded.</p>}
      {vote.error && (
        <p role="alert">
          {vote.error instanceof ApiError
            ? friendlyError(vote.error.code)
            : 'Could not record your vote.'}
        </p>
      )}
    </>
  );
}

function Runner({ card }: { card: Approval }) {
  const me = useMe().data;
  const runner = useRunnerStatus(me?.org.id);
  const status = runner.data;
  if (runner.isPending) return <p role="status">Loading runner…</p>;
  if (
    !status ||
    runner.isError ||
    status.status !== 'online' ||
    (card.runner_id &&
      status.install_id !== card.runner_id &&
      !status.groups.some((g) => g.id === card.runner_id))
  )
    return <p>Runner unavailable. Ask a runner administrator to review the proposal.</p>;
  const write =
    me?.credential.actor_kind === 'human' && me.credential.scopes.includes('runner:admin');
  return (
    <Proposals
      status={status}
      proposalId={card.id}
      canDecide={!!write && (me.org.role === 'owner' || me.org.role === 'admin')}
      canReviewProjectCredentials={write}
    />
  );
}

function Publish({ project, id }: { project: string; id: string }) {
  const me = useMe().data;
  const role = useMyProjectRole(project, me?.user?.id);
  return (
    <ProposalDetail
      project={project}
      proposal={id}
      inlineAllowed={role === 'admin' && !!me?.credential.scopes.includes('runbooks:publish')}
    />
  );
}
function Details({ card }: { card: Approval }) {
  const { project_id: project, execution_id: execution, id, approval } = card;
  if (approval === 'step' && execution) return <Step execution={execution} id={id} />;
  if (approval === 'publish' && project) return <Publish project={project} id={id} />;
  if (approval === 'git' && project) return <Review inline project={project} batch={id} />;
  if (approval === 'runner') return <Runner card={card} />;
  return (
    <p>This card lacks the details needed to decide. Check the full page for eligible reviewers.</p>
  );
}

// Some cards name the run or installation. Deep-link to the review itself.
function reviewUrl(card: Approval) {
  const href = safeUrl(card.href);
  if (!href) return;
  const url = new URL(href);
  if (card.approval === 'step' && url.pathname.startsWith('/x/'))
    url.searchParams.set('step', card.id);
  if (
    card.approval === 'runner' &&
    url.pathname.startsWith('/runner/') &&
    !url.pathname.endsWith('/proposals')
  ) {
    url.pathname = url.pathname.replace(/\/$/, '') + '/proposals';
    url.searchParams.set('tab', 'all');
    url.hash = encodeURIComponent(card.id);
  }
  return url.href;
}

export default function ApprovalCard({ card }: { card: Approval }) {
  const href = reviewUrl(card);
  return (
    <section
      aria-label="Approval review"
      className="group/review grid min-w-0 gap-3 rounded-xl border border-edge bg-surface p-3.5 shadow-card [&_*]:min-w-0 [&_pre]:max-w-full [&_pre]:overflow-auto"
    >
      <Details card={card} />
      {href && (
        <Button
          asChild
          variant="secondary"
          className="w-full group-[:not(:has(button:enabled))]/review:bg-accent group-[:not(:has(button:enabled))]/review:text-accent-fg"
        >
          <a href={href}>Open full page</a>
        </Button>
      )}
    </section>
  );
}
