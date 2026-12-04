import { DataTable } from '../lists/DataTable';
import { useState } from 'react';
import type { components } from '../../api/schema';
import { cn } from '../primitives/cn';
import { MonoRef } from '../status/MonoRef';
import { EmptyState } from '../layout/EmptyState';
import { Button } from '../primitives/button';
import { formatRelativeTime, formatDuration } from '../../lib/format';
import { Send, CheckCircle2, XCircle, RotateCw, KeyRound } from 'lucide-react';

export type DeliveryView = components['schemas']['DeliveryView'];
export type DeliveryAttemptView = components['schemas']['DeliveryAttemptView'];

export type DeliveryStatus = 'delivered' | 'retrying' | 'failed' | 'secret_unavailable';

export interface DeliveryTableProps {
  deliveries: DeliveryView[];
  onSelectDelivery?: (delivery: DeliveryView) => void;
  onLoadMore?: () => void;
  hasMore?: boolean;
  isLoadingMore?: boolean;
  now?: number;
  className?: string;
}

export function getDeliveryStatus(delivery: DeliveryView): DeliveryStatus {
  if (delivery.failure === 'secret_unavailable' || delivery.failure?.includes('secret')) {
    return 'secret_unavailable';
  }
  if (delivery.state === 'delivered') {
    return 'delivered';
  }
  if (delivery.state === 'failed') {
    return 'failed';
  }
  if (
    delivery.next_attempt_at_ms != null ||
    delivery.attempts.some((a) => a.outcome === 'retry') ||
    delivery.state === 'pending'
  ) {
    return 'retrying';
  }
  return 'failed';
}

function DeliveryStatusBadge({ status }: { status: DeliveryStatus }) {
  switch (status) {
    case 'delivered':
      return (
        <span
          data-slot="delivery-status"
          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-2xs font-medium bg-verdict-pass-bg text-verdict-pass-fg border border-verdict-pass-border"
        >
          <CheckCircle2 className="size-3" aria-hidden="true" />
          <span>delivered</span>
        </span>
      );
    case 'retrying':
      return (
        <span
          data-slot="delivery-status"
          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-2xs font-medium bg-verdict-warn-bg text-verdict-warn-fg border border-verdict-warn-border"
        >
          <RotateCw className="size-3" aria-hidden="true" />
          <span>retrying</span>
        </span>
      );
    case 'failed':
      return (
        <span
          data-slot="delivery-status"
          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-2xs font-medium bg-verdict-fail-bg text-verdict-fail-fg border border-verdict-fail-border"
        >
          <XCircle className="size-3" aria-hidden="true" />
          <span>failed</span>
        </span>
      );
    case 'secret_unavailable':
      return (
        <span
          data-slot="delivery-status"
          className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-2xs font-medium bg-accent/10 text-accent border border-accent/30"
        >
          <KeyRound className="size-3" aria-hidden="true" />
          <span>secret_unavailable</span>
        </span>
      );
  }
}

export function DeliveryTable({
  deliveries,
  onSelectDelivery,
  onLoadMore,
  hasMore = false,
  isLoadingMore = false,
  now: propNow,
  className,
}: DeliveryTableProps) {
  const [mountedNow] = useState(() => Date.now());
  const now = propNow ?? mountedNow;

  return (
    <DataTable
      label="Webhook deliveries"
      filterColumns={['Status']}
      className={className}
      columns={['Event', 'Status', 'Attempts', 'Response', 'Next retry', 'Duration']}
      emptyState={
        <EmptyState
          icon={Send}
          title="No webhook deliveries"
          description="Trigger an event subscribed to by this webhook to see its delivery."
        />
      }
      cursor={
        onLoadMore
          ? { hasMore, loading: isLoadingMore, loadMore: onLoadMore, label: 'Load more deliveries' }
          : undefined
      }
      rows={deliveries.map((delivery) => {
        const status = getDeliveryStatus(delivery);
        const last = delivery.attempts.at(-1);
        return {
          id: delivery.id,
          values: [
            `${delivery.event_type} ${delivery.id}`,
            status,
            delivery.attempts.length,
            last?.status,
            delivery.next_attempt_at_ms,
            last?.latency_ms,
          ],
          cells: [
            <div className="grid">
              {onSelectDelivery ? (
                <Button variant="link" size="inline" onClick={() => onSelectDelivery(delivery)}>
                  {delivery.event_type}
                </Button>
              ) : (
                <span className="font-semibold">{delivery.event_type}</span>
              )}
              <MonoRef>{delivery.id.slice(0, 12)}</MonoRef>
            </div>,
            <DeliveryStatusBadge status={status} />,
            delivery.attempts.length,
            last?.status ? (
              <span
                className={cn(
                  'rounded px-1.5 py-0.5 font-mono',
                  last.status >= 200 && last.status < 300
                    ? 'bg-verdict-pass-bg text-verdict-pass-fg'
                    : 'bg-verdict-fail-bg text-verdict-fail-fg',
                )}
              >
                {last.status}
              </span>
            ) : (
              '—'
            ),
            delivery.next_attempt_at_ms
              ? formatRelativeTime(delivery.next_attempt_at_ms, now)
              : '—',
            last?.latency_ms != null ? formatDuration(last.latency_ms) : '—',
          ],
        };
      })}
    />
  );
}
