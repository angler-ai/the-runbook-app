import { RotateCw } from 'lucide-react';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { api, ApiError, type Schemas } from '../../api/client';
import {
  ConfirmDialog,
  OutputsForm,
  initialDraft,
  validateDraft,
  type FormDraft,
  type JsonSchema,
} from '../../ui/actions';
import { Button } from '../../ui/primitives/button';
import { runbookQueryOptions } from '../editor/hooks';
import { friendlyError } from './gating';
import { useRerun } from './hooks';

export function RerunDialog({
  header,
  secondary,
}: {
  header: Schemas['ExecutionView'];
  secondary?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [same, setSame] = useState(false);
  const navigate = useNavigate();
  const rerun = useRerun(header.id);
  const original = header.runbook_version;
  const book = useQuery({
    ...runbookQueryOptions(header.runbook_id ?? ''),
    enabled: open && !!header.runbook_id,
    // A version may have been published since the header fetched the runbook.
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const latest = book.data?.latest_version;
  const choice = latest != null && (original == null || latest > original);
  const pinned = original == null ? 'preview' : `v${original}`;
  const version = choice && !same ? latest : undefined;
  const [draft, setDraft] = useState<FormDraft>();
  const form = useQuery({
    queryKey: ['rerun-form', header.id, version],
    enabled: open && !book.isFetching,
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    queryFn: async () =>
      (
        await api.GET('/v1/executions/{exe}/rerun-form', {
          params: { path: { exe: header.id }, query: { version } },
        })
      ).data!,
  });
  const schema = (form.data?.schema ?? {}) as JsonSchema;
  const values = draft ?? initialDraft(schema, form.data?.inputs);
  const checked = validateDraft(schema, values);
  const [submitted, setSubmitted] = useState(false);
  const error = rerun.error;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (rerun.isPending) return;
        setOpen(next);
        setDraft(undefined);
        setSubmitted(false);
        setSame(false);
        rerun.reset();
      }}
      trigger={
        <Button variant={secondary ? 'secondary' : 'primary'}>
          <RotateCw aria-hidden="true" />
          Rerun
        </Button>
      }
      title={`Rerun ${header.runbook_slug ?? header.title}?`}
      description="Check the inputs and re-enter credentials. Blank optional inputs use version defaults. Initial fields stay the same."
      pending={rerun.isPending}
      confirmDisabled={book.isFetching || !form.data}
      confirmLabel="Start rerun"
      error={
        form.isError
          ? 'Could not load inputs. Close and reopen to retry.'
          : error instanceof ApiError
            ? error.code === 'execution.inputs_invalid'
              ? [
                  'The original inputs or fields don’t match this version.',
                  ...error.errors.map((e) => e.path),
                ].join(' ')
              : friendlyError(error.code)
            : error
              ? 'Could not start the run. Try again.'
              : undefined
      }
      onConfirm={() => {
        setSubmitted(true);
        if (!form.data || Object.keys(checked.errors).length) return;
        rerun.mutate(
          { version, inputs: checked.values },
          {
            onSuccess: (created) => {
              setOpen(false);
              void navigate({ to: '/x/$exe', params: { exe: created.id } });
            },
          },
        );
      }}
    >
      {book.isFetching ? (
        <p role="status">Checking versions…</p>
      ) : choice ? (
        <fieldset disabled={rerun.isPending} className="grid gap-2">
          <legend>Version</legend>
          {[false, true].map((option) => (
            <label key={String(option)}>
              <input
                type="radio"
                name="rerun-version"
                checked={same === option}
                onChange={() => {
                  setDraft(undefined);
                  setSubmitted(false);
                  setSame(option);
                  rerun.reset();
                }}
              />{' '}
              {option ? `Same as this run (${pinned})` : `Latest (v${latest})`}
            </label>
          ))}
        </fieldset>
      ) : (
        <p>
          {book.isError ? 'Could not check for updates. ' : ''}Same as this run ({pinned})
        </p>
      )}
      <div className="max-h-[30vh] overflow-auto text-sm [overflow-wrap:anywhere]">
        {form.data && (
          <>
            {form.data.removed.length > 0 && (
              <p>Removed in this version: {form.data.removed.join(', ')}</p>
            )}
            <OutputsForm
              schema={schema}
              values={values}
              disabled={rerun.isPending}
              onValuesChange={(next) => {
                setDraft(next);
                rerun.reset();
              }}
              errors={
                error instanceof ApiError
                  ? error.errors
                  : submitted
                    ? Object.entries(checked.errors).map(([field, message]) => ({ field, message }))
                    : []
              }
            />
          </>
        )}
      </div>
    </ConfirmDialog>
  );
}
