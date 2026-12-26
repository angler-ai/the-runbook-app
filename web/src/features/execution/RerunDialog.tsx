import { RotateCw } from 'lucide-react';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { ApiError, type Schemas } from '../../api/client';
import { ConfirmDialog } from '../../ui/actions';
import { Button } from '../../ui/primitives/button';
import { runbookQueryOptions } from '../editor/hooks';
import { friendlyError } from './gating';
import { useRerun } from './hooks';
import { inputValue } from './inputValue';

export function RerunDialog({ header }: { header: Schemas['ExecutionView'] }) {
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
  const inputs = Object.entries(header.inputs);
  const error = rerun.error;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => {
        if (rerun.isPending) return;
        setOpen(next);
        setSame(false);
        rerun.reset();
      }}
      trigger={
        <Button>
          <RotateCw aria-hidden="true" />
          Rerun
        </Button>
      }
      title={`Rerun ${header.runbook_slug ?? header.title}?`}
      description="The new run uses the original inputs and initial fields."
      pending={rerun.isPending}
      confirmDisabled={book.isFetching}
      confirmLabel="Start rerun"
      error={
        error instanceof ApiError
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
      onConfirm={() =>
        rerun.mutate(choice && !same ? { version: latest } : {}, {
          onSuccess: (created) => {
            setOpen(false);
            void navigate({ to: '/x/$exe', params: { exe: created.id } });
          },
        })
      }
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
        {inputs.length ? 'Inputs' : 'No inputs'}
        {inputs.map(([key, v]) => (
          <p key={key} className="font-mono">
            {key}={inputValue(key, v)}
          </p>
        ))}
      </div>
    </ConfirmDialog>
  );
}
