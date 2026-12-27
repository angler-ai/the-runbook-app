import { ResolveReceipt } from './ResolveReceipt';
import { StatusPill } from '../../ui/status/StatusPill';
import { nativeSelectClasses } from '../../ui/primitives/input';
import { useNavigate, useParams, useSearch, Link } from '@tanstack/react-router';
import { useState } from 'react';
import { useMeta } from '../../api/hooks';
import { ErrorState, PageHeader } from '../../ui/layout';
import { Button } from '../../ui/primitives';
import { useOrgContext } from '../context/OrgContext';
import { Rows } from '../runner/presentation';
import { textLink } from '../runner/runnerForms';
import {
  functionsUnavailableMessage,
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
