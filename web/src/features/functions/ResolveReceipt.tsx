import { actionId, runAction } from '../execution/actions';
import { useInvalidateExecution } from '../execution/hooks';
import { nativeSelectClasses } from '../../ui/primitives/input';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { ApiError } from '../../api/client';
import { Button, Input, Textarea } from '../../ui/primitives';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/primitives/dialog';
import { functionApi, functionError, receiptLabel, type Receipt } from './api';

export function ResolveReceipt({
  project,
  receipt,
  onClose,
}: {
  project: string;
  receipt: Receipt;
  onClose: () => void;
}) {
  const invalidate = useInvalidateExecution(receipt.execution_id ?? '');
  const referenceField = useId();
  const reasonField = useId();
  const [action, setAction] = useState<'applied' | 'no_effect_verified'>('applied');
  const [current, setCurrent] = useState(receipt);
  const [reason, setReason] = useState('');
  const [reference, setReference] = useState('');
  const client = useQueryClient();
  const resolve = useMutation({
    mutationFn: () => {
      const request = {
        action,
        reason: reason.trim(),
        ...(action === 'applied' && { provider_ref: reference.trim() }),
      };
      return runAction(
        actionId('resolve-receipt', { project, id: receipt.id, etag: current.etag, request }),
        (key) => functionApi.resolve(project, current, request, key),
      );
    },
    onError: async (error) => {
      if (error instanceof ApiError && error.code === 'receipt.revision_changed') {
        const latest = error.body.current as Receipt | undefined;
        if (latest?.id === receipt.id && typeof latest.etag === 'string') setCurrent(latest);
        await client.invalidateQueries({ queryKey: ['operation-receipts', project] });
      }
    },
    onSuccess: async () => {
      if (receipt.execution_id) invalidate();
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
          <DialogDescription>
            Verify the write with the provider first. Recording no effect may retry the operation.
            If it was applied, enter its provider reference for {receipt.node_id}.
          </DialogDescription>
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
                : functionError(resolve.error)}{' '}
              {receipt.execution_id && (
                <a
                  className="underline"
                  href={
                    '/x/' +
                    encodeURIComponent(receipt.execution_id) +
                    '?step=' +
                    encodeURIComponent(receipt.step_run_id ?? '')
                  }
                >
                  Review the step before retrying
                </a>
              )}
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
