import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError, type Schemas } from '../../api/client';
import { Button } from '../../ui/primitives/button';
import { fieldClasses, nativeSelectClasses } from '../../ui/primitives/input';
import { actionId, runAction } from './actions';
import { useInvalidateExecution } from './hooks';
import type { NameOf } from '../../ui/execution/names';

export function Reassign({
  section,
  executionId,
  nameOf,
  teamName,
}: {
  section: Schemas['StepSection'];
  executionId: string;
  nameOf: NameOf;
  teamName: NameOf;
}) {
  const [to, setTo] = useState('');
  const [reason, setReason] = useState('');
  const refresh = useInvalidateExecution(executionId);
  const sr = section.step_run_id;
  const move = useMutation({
    mutationFn: (revision: number) => {
      const body = { to, revision, reason: reason.trim() || null };
      return runAction(actionId('reassign', { sr, body }), (key) =>
        api.POST('/v1/step-runs/{sr}/reassign', {
          params: { path: { sr }, header: { 'Idempotency-Key': key } },
          body,
        }),
      );
    },
    onSuccess: () => {
      setTo('');
      setReason('');
      refresh();
    },
    onError: refresh,
  });
  const route = section.routing;
  if (!route) return null;
  const code = move.error instanceof ApiError ? move.error.code : '';
  return (
    <div className="grid min-w-0 gap-2 py-2 text-sm wrap-anywhere">
      {route.history.map((r) => (
        <div key={r.revision} className="text-fg-muted">
          {r.agent ? `Agent for ${nameOf(r.by)}` : nameOf(r.by)} reassigned to{' '}
          {r.to.kind === 'user' ? nameOf(r.to.reference) : `team ${teamName(r.to.reference)}`}
          {r.reason ? ' · ' + r.reason : ''}
        </div>
      ))}
      {section.status === 'claimed' && route.choices.length > 0 ? (
        <p>Release the current claim before reassigning.</p>
      ) : route.choices.length > 0 ? (
        <details>
          <summary className="cursor-pointer text-accent">Reassign</summary>
          <div className="mt-2 grid gap-2">
            <label>
              Assign to
              <select
                className={nativeSelectClasses}
                value={to}
                onChange={(e) => setTo(e.target.value)}
              >
                <option value="">Choose a recipient</option>
                {route.choices.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Reason (optional)
              <input
                className={fieldClasses + ' h-11 sm:h-[34px]'}
                value={reason}
                maxLength={1000}
                onChange={(e) => setReason(e.target.value)}
              />
            </label>
            <Button
              type="button"
              disabled={!to || move.isPending}
              onClick={() => move.mutate(route.revision)}
            >
              Confirm reassignment
            </Button>
          </div>
        </details>
      ) : null}
      {move.error ? (
        <p role="alert">
          {code === 'step.claim_active'
            ? 'Release the current claim first.'
            : code === 'step.assignment_changed'
              ? 'The assignment changed. Review it again.'
              : code === 'auth.forbidden'
                ? 'Only an eligible assignee or editor can reassign this step.'
                : 'Cannot reassign this step. Check the recipient and try again.'}
        </p>
      ) : null}
    </div>
  );
}
