import { useState, useId } from 'react';
import { useMutation } from '@tanstack/react-query';
import { api, ApiError, type Schemas } from '../../api/client';
import {
  ConfirmDialog,
  OutputsForm,
  initialDraft,
  validateDraft,
  type JsonSchema,
} from '../../ui/actions';
import { Button, Input, Textarea } from '../../ui/primitives';
import { nativeSelectClasses } from '../../ui/primitives/input';
import { actionId, runAction } from './actions';
import { useInvalidateExecution, type StepSectionData } from './hooks';

export function SupplyResult({
  executionId,
  section,
}: {
  executionId: string;
  section: StepSectionData;
}) {
  const summaryId = useId();
  const reasonId = useId();
  const [open, setOpen] = useState(false);
  const source = section.override_schema as JsonSchema;
  // Timeout amendments are partial. Allow an absent boolean alongside true and false.
  const schema = {
    ...source,
    properties: Object.fromEntries(
      Object.entries(source.properties ?? {}).map(([name, prop]) => [
        name,
        prop.type === 'boolean' ? { ...prop, type: 'string', enum: ['true', 'false'] } : prop,
      ]),
    ),
  };
  const [values, setValues] = useState(() => initialDraft(schema, section.outputs));
  const [reason, setReason] = useState('');
  const [summary, setSummary] = useState(section.summary ?? '');
  const [verdict, setVerdict] = useState(section.verdict ?? '');
  const invalidate = useInvalidateExecution(executionId);
  const sr = section.step_run_id;
  const save = useMutation({
    mutationFn: (body: Schemas['OverrideRequest']) =>
      runAction(actionId('supply', { sr, body }), async (key) => {
        await api.POST('/v1/step-runs/{sr}/overrides', {
          params: { path: { sr }, header: { 'Idempotency-Key': key } },
          body,
        });
      }),
    onSuccess: () => setOpen(false),
    onSettled: invalidate,
  });
  const checked = validateDraft(schema, values);
  for (const [name, prop] of Object.entries(source.properties ?? {})) {
    if (prop.type === 'boolean' && Object.hasOwn(checked.values, name))
      checked.values[name] = checked.values[name] === 'true';
  }
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (save.isPending) return;
        if (next) {
          setReason('');
          setValues(initialDraft(schema, section.outputs));
          setSummary(section.summary ?? '');
          setVerdict(section.verdict ?? '');
          save.reset();
        }
        setOpen(next);
      }}
      trigger={<Button>Supply result</Button>}
      title="Supply a timed-out result"
      description="This records an amendment. The timeout remains and no work runs again."
      confirmLabel="Record result"
      pending={save.isPending}
      confirmDisabled={!reason.trim() || !!Object.keys(checked.errors).length}
      error={
        save.isError ? (
          <span>
            Could not record this result. Check the values and{' '}
            <a className="underline" href={'?step=' + encodeURIComponent(sr)}>
              review the step
            </a>{' '}
            before retrying.
          </span>
        ) : undefined
      }
      onConfirm={() =>
        save.mutate({
          reason: reason.trim(),
          to: {
            status: 'timed_out',
            outputs: checked.values,
            summary: summary || null,
            verdict: (verdict as Schemas['Verdict']) || null,
          },
        })
      }
    >
      <OutputsForm
        schema={schema}
        values={values}
        onValuesChange={setValues}
        disabled={save.isPending}
        errors={
          save.error instanceof ApiError
            ? save.error.errors
            : Object.entries(checked.errors).map(([field, message]) => ({ field, message }))
        }
      />
      <label>
        Verdict
        <select
          className={nativeSelectClasses}
          value={verdict}
          onChange={(e) => setVerdict(e.target.value)}
        >
          <option value="">None</option>
          {['pass', 'warn', 'fail'].map((v) => (
            <option key={v}>{v}</option>
          ))}
        </select>
      </label>
      <label htmlFor={summaryId}>
        Summary
        <Input id={summaryId} value={summary} onChange={(e) => setSummary(e.target.value)} />
      </label>
      <label htmlFor={reasonId}>
        Reason
        <Textarea
          id={reasonId}
          required
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
    </ConfirmDialog>
  );
}
