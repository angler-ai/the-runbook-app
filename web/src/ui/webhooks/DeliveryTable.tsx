import { StatusPill } from '../status/StatusPill';
import { DataTable } from '../lists/DataTable';
import { useState } from 'react';
import type { components } from '../../api/schema';
import { cn } from '../primitives/cn';
import { MonoRef } from '../status/MonoRef';
import { EmptyState } from '../layout/EmptyState';
import { Button } from '../primitives/button';
import { formatRelativeTime, formatDuration } from '../../lib/format';
import { Send } from 'lucide-react';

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

const deliveryLabels: Record<DeliveryStatus, string> = {
  delivered: 'Delivered',
  retrying: 'Retrying',
  failed: 'Failed',
  secret_unavailable: 'Secret unavailable',
};

function DeliveryStatusBadge({ status }: { status: DeliveryStatus }) {
  return (
    <span data-slot="delivery-status">
      <StatusPill
        status={status === 'delivered' ? 'succeeded' : status === 'retrying' ? 'waiting' : 'failed'}
        label={deliveryLabels[status]}
        className="h-auto min-h-[22px] whitespace-normal"
      />
    </span>
  );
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
      stackAt="compact"
      numericColumns={['Attempts', 'Response', 'Duration']}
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
                <Button
                  variant="link"
                  size="inline"
                  className="min-w-0 justify-start whitespace-normal text-left wrap-anywhere"
                  onClick={() => onSelectDelivery(delivery)}
                >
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
