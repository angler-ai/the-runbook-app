import { StatusPill } from '../../ui/status/StatusPill';
import { nativeSelectClasses } from '../../ui/primitives/input';
import { useNavigate, useParams, useSearch, Link } from '@tanstack/react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { ApiError } from '../../api/client';
import { useMeta } from '../../api/hooks';
import { ErrorState, PageHeader } from '../../ui/layout';
import { Button, Input, Textarea } from '../../ui/primitives';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/primitives/dialog';
import { useOrgContext } from '../context/OrgContext';
import { Rows } from '../runner/presentation';
import { textLink } from '../runner/runnerForms';
import {
  functionsUnavailableMessage,
  functionApi,
  functionError,
  receiptLabel,
  useFunctionAccess,
  useReceipts,
  type Receipt,
} from './api';

function receiptTone(state: string) {
  switch (state) {
    case 'reserved':
      return 'queued';
    case 'sending':
    case 'confirmed':
      return 'running';
    case 'completed':
      return 'succeeded';
    case 'outcome_unknown':
      return 'waiting';
    default:
      return 'skipped';
  }
}

export function ReceiptsPage() {
  const { project: projectRef } = useParams({ strict: false }) as { project: string };
  const search = useSearch({ from: '/_authenticated/p/$project/receipts' });
  const navigate = useNavigate({ from: '/p/$project/receipts' });
  const { resolveProject } = useOrgContext();
  const project = resolveProject(projectRef)?.id;
  const meta = useMeta();
  const [selected, setSelected] = useState<Receipt>();
  const enabled = meta.data?.capabilities?.functions === true;
  const receipts = useReceipts(project, enabled, {
    receipt: search.receipt,
    step_run_id: search.step,
    state: search.state,
  });
  const { canPublish: canResolve } = useFunctionAccess(project ?? '', enabled && Boolean(project));
  const visible = receipts.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <>
      <PageHeader
        title="Operation receipts"
        description={
          enabled
            ? 'Review recorded operations and resolve uncertain outcomes.'
            : meta.isPending
              ? undefined
              : functionsUnavailableMessage
        }
      />
      {meta.isPending && <p role="status">Checking receipt availability…</p>}
      {meta.isError && (
        <ErrorState
          title="Could not check receipt availability"
          onRetry={() => void meta.refetch()}
        />
      )}
      {enabled && project && (
        <>
          {(search.step || search.receipt) && (
            <Link
              className={textLink}
              to="/p/$project/receipts"
              params={{ project: projectRef }}
              search={{ receipt: undefined, step: undefined }}
            >
              View all receipts
            </Link>
          )}
          {!search.receipt && (
            <label className="mb-3 flex w-full items-center gap-2 text-sm sm:w-72">
              Status
              <select
                className={nativeSelectClasses}
                value={search.state ?? ''}
                onChange={(event) => {
                  const state = event.target.value || undefined;
                  void navigate({ search: { ...search, state } });
                }}
              >
                <option value="">All statuses</option>
                {[
                  'reserved',
                  'sending',
                  'confirmed',
                  'completed',
                  'outcome_unknown',
                  'resolved_no_effect',
                ].map((state) => (
                  <option key={state} value={state}>
                    {receiptLabel(state)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {receipts.isPending && <p role="status">Loading receipts…</p>}
          {receipts.isError && (
            <ErrorState
              title="Could not load receipts"
              message={functionError(receipts.error)}
              onRetry={() => void receipts.refetch()}
            />
          )}
          {receipts.isSuccess &&
            (visible.length || receipts.hasNextPage ? (
              <Rows
                label="Operation receipts"
                table={{
                  unsortable: ['Actions'],
                  cursor: {
                    hasMore: receipts.hasNextPage,
                    loading: receipts.isFetchingNextPage,
                    loadMore: () => void receipts.fetchNextPage(),
                    label: 'Load more receipts',
                  },
                }}
                columns={['Step', 'Status', 'Last change', 'Provider reference', 'Actions']}
                rows={visible.map((receipt) => ({
                  id: receipt.id,
                  values: [receipt.node_id, receiptLabel(receipt.state), receipt.updated_at_ms],
                  cells: [
                    receipt.execution_id ? (
                      <Link
                        className={textLink}
                        to="/x/$exe"
                        params={{ exe: receipt.execution_id }}
                      >
                        {receipt.node_id}
                      </Link>
                    ) : (
                      receipt.node_id
                    ),
                    <div>
                      <StatusPill
                        label={receiptLabel(receipt.state)}
                        status={receiptTone(receipt.state)}
                      />
                      {receipt.resolution?.reason && (
                        <p className="text-xs text-fg-muted">{receipt.resolution.reason}</p>
                      )}
                    </div>,
                    new Date(receipt.updated_at_ms).toLocaleString(),
                    receipt.provider_ref ?? 'None',
                    canResolve && receipt.state === 'outcome_unknown' ? (
                      <Button size="sm" variant="secondary" onClick={() => setSelected(receipt)}>
                        Resolve
                      </Button>
                    ) : null,
                  ],
                }))}
              />
            ) : (
              <p className="py-3 text-sm text-fg-muted">No receipts found.</p>
            ))}
          {selected && (
            <ResolveReceipt
              project={project}
              receipt={selected}
              onClose={() => setSelected(undefined)}
            />
          )}
        </>
      )}
    </>
  );
}

function ResolveReceipt({
  project,
  receipt,
  onClose,
}: {
  project: string;
  receipt: Receipt;
  onClose: () => void;
}) {
  const referenceField = useId();
  const reasonField = useId();
  const [action, setAction] = useState<'applied' | 'no_effect_verified'>('applied');
  const [current, setCurrent] = useState(receipt);
  const [reason, setReason] = useState('');
  const [reference, setReference] = useState('');
  const client = useQueryClient();
  const resolve = useMutation({
    mutationFn: () =>
      functionApi.resolve(project, current, {
        action,
        reason: reason.trim(),
        ...(action === 'applied' && { provider_ref: reference.trim() }),
      }),
    onError: async (error) => {
      if (error instanceof ApiError && error.code === 'receipt.revision_changed') {
        const latest = error.body.current as Receipt | undefined;
        if (latest?.id === receipt.id && typeof latest.etag === 'string') setCurrent(latest);
        await client.invalidateQueries({ queryKey: ['operation-receipts', project] });
      }
    },
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['operation-receipts', project] });
      onClose();
    },
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !resolve.isPending) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Resolve receipt</DialogTitle>
          <DialogDescription>Record what you verified for {receipt.node_id}.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            resolve.mutate();
          }}
        >
          <label className="grid gap-1 text-sm">
            Verified outcome
            <select
              className={nativeSelectClasses}
              value={action}
              onChange={(event) =>
                setAction(event.target.value === 'applied' ? 'applied' : 'no_effect_verified')
              }
            >
              <option value="applied">Operation applied</option>
              <option value="no_effect_verified">No effect verified</option>
            </select>
          </label>
          {action === 'applied' && (
            <label htmlFor={referenceField} className="grid gap-1 text-sm">
              Provider reference{' '}
              <Input
                id={referenceField}
                required
                maxLength={512}
                value={reference}
                onChange={(event) => setReference(event.target.value)}
              />
            </label>
          )}
          <label htmlFor={reasonField} className="grid gap-1 text-sm">
            Reason{' '}
            <Textarea
              id={reasonField}
              required
              maxLength={2048}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          {resolve.isError && (
            <p role="alert">
              {current.etag !== receipt.etag
                ? `Current status: ${receiptLabel(current.state)}. Review before submitting again.`
                : functionError(resolve.error)}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={resolve.isPending}
              onClick={onClose}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={
                current.state !== 'outcome_unknown' ||
                !reason.trim() ||
                (action === 'applied' && !reference.trim()) ||
                resolve.isPending
              }
            >
              Record resolution
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
