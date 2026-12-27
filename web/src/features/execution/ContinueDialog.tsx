import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { api, ApiError } from '../../api/client';
import { ConfirmDialog } from '../../ui/actions';
import { Button } from '../../ui/primitives/button';
import { actionId, runAction } from './actions';

export function refusal(error: unknown, terminalReason?: string | null) {
  if (!(error instanceof ApiError)) return 'Could not check this run. Try again.';
  switch (error.code) {
    case 'continuation.dependent_write':
      return 'A completed step used a result that must run again. Check its external effects before using Rerun.';
    case 'continuation.file_limit':
      return 'Copying evidence would exceed the file limit for this run or step. Ask an admin to check upload limits.';
    case 'continuation.storage_quota':
      return 'The organization lacks space for these evidence files. Free storage before continuing.';
    case 'continuation.evidence_too_large':
      return 'The evidence exceeds the 64 MiB copy limit. Review the files before using Rerun.';
    case 'continuation.disabled':
      return 'Continue is disabled. Set RUNBOOK_ENABLE_V06_FORMATS=1 on the server to enable it.';
    case 'continuation.parallel_edit':
      return 'The title, tags or fields changed during parallel work. Rerun from the beginning to use consistent values.';
    case 'continuation.source_changed':
      return 'The run changed. Close this dialog and review the updated plan.';
    case 'continuation.write_already_applied':
      return 'A write already took effect. Review the step receipt before deciding how to recover.';
    case 'receipt.outcome_unknown':
      return 'A write is unconfirmed. Ask an admin to verify the receipt on the affected step.';
    case 'continuation.no_failed_step':
      if (
        terminalReason?.startsWith('expression.') ||
        terminalReason === 'execution.outputs_too_large'
      ) {
        return 'No step failed. The run ended while preparing its outputs, so there is nothing to continue. Check the run outputs and use Rerun to start again.';
      }
      return 'No step failed. The runbook ended this run itself, so there is nothing to continue. Use Rerun to start again.';
    case 'continuation.result_missing':
      return 'A required result or evidence file is missing. Check the step and supply a verified result if possible.';
    case 'continuation.prefix_changed':
      return 'The earlier steps would produce different results. Review them before using Rerun.';
    default:
      return 'This run cannot continue. Review the failure and any writes before using Rerun.';
  }
}

export function Continuations({ runs }: { runs?: string[] | null }) {
  if (!runs?.length) return null;
  return (
    <div>
      Already continued in{' '}
      <ul>
        {runs.map((run, index) => (
          <li key={run}>
            <a className="text-accent" href={'/x/' + run}>
              Continuation {index + 1}
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ContinueDialog({
  id,
  project,
  terminalReason,
  sections = [],
}: {
  id: string;
  project?: string;
  terminalReason?: string | null;
  sections?: { path: string; title?: string | null }[];
}) {
  const stepName = (path: string) => {
    const title = sections.find((s) => s.path === path)?.title;
    return title ? (
      <>
        {title} <span className="font-mono text-xs font-normal text-fg-muted">{path}</span>
      </>
    ) : (
      path
    );
  };
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const plan = useQuery({
    queryKey: ['continuation', id],
    enabled: open,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async () =>
      (await api.GET('/v1/executions/{exe}/continuation', { params: { path: { exe: id } } })).data!,
  });
  const start = useMutation({
    mutationFn: (source_sequence: number) =>
      runAction(
        actionId('continue', { id, source_sequence }),
        async (key) =>
          (
            await api.POST('/v1/executions/{exe}/continue', {
              params: { path: { exe: id }, header: { 'Idempotency-Key': key } },
              body: { source_sequence },
            })
          ).data!,
      ),
    onSuccess: (created) => {
      if (created) {
        setOpen(false);
        void navigate({ to: '/x/$exe', params: { exe: created.id } });
      }
    },
  });
  const data = plan.data;
  const error = plan.error ?? start.error;
  const noFailure = error instanceof ApiError && error.code === 'continuation.no_failed_step';
  const target = (error instanceof ApiError ? error.body.recovery_target : undefined) as
    { execution_id: string; step_run_id: string; path: string; receipt_id?: string } | undefined;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(v) => {
        if (!start.isPending) {
          start.reset();
          setOpen(v);
        }
      }}
      title="Continue this run?"
      description={
        noFailure
          ? refusal(error, terminalReason)
          : 'Start a new run with the same version and inputs. Cleanup runs again for reopened work.'
      }
      trigger={<Button>Continue</Button>}
      pending={start.isPending}
      confirmDisabled={noFailure || !data || plan.isFetching || plan.isError}
      confirmLabel="Start continuation"
      error={error && !noFailure ? refusal(error) : undefined}
      onConfirm={() => {
        if (data) start.mutate(data.source_sequence);
      }}
    >
      {plan.isFetching ? <p role="status">Checking completed work…</p> : null}
      {data && !noFailure ? (
        <div className="grid max-h-72 gap-3 overflow-y-auto text-sm">
          <Continuations runs={data.continuations} />
          <p>
            Restart at <strong>{stepName(data.failure)}</strong>
          </p>
          {(
            [
              ['Copied results', data.copied],
              ['Completed steps to run again', data.repeat_completed],
              ['Approvals to request again', data.repeat_approvals],
              ['Writes that may repeat', data.repeat_writes],
            ] as const
          ).map(([label, paths]) =>
            paths.length ? (
              <div key={label}>
                <strong>{label}</strong>
                <ul>
                  {paths.map((path) => (
                    <li key={path}>{stepName(path)}</li>
                  ))}
                </ul>
              </div>
            ) : null,
          )}
          {data.repeat_approvals.length ? <p>{data.approval_reason}</p> : null}
          {data.repeat_writes.length ? (
            <p>
              Check the external system before continuing. A failed step may already have changed
              it.
            </p>
          ) : null}
        </div>
      ) : null}
      {target ? (
        <a
          href={
            target.receipt_id && project
              ? `/p/${encodeURIComponent(project)}/receipts?step=${encodeURIComponent(target.step_run_id)}`
              : `/x/${encodeURIComponent(target.execution_id)}?view=steps&step=${encodeURIComponent(target.step_run_id)}`
          }
          className="text-accent"
          onClick={() => setOpen(false)}
        >
          Review {target.receipt_id && project ? 'receipt for' : 'step'} {target.path}
        </a>
      ) : null}
    </ConfirmDialog>
  );
}
