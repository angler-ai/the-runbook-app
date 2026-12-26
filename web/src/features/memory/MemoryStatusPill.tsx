import { StatusPill } from '../../ui/status/StatusPill';
import type { MemoryStatus } from './hooks';

export function MemoryStatusPill({ status }: { status: MemoryStatus }) {
  if (status === 'proposed') return <StatusPill status="waiting" label="Proposed" />;
  if (status === 'archived') return <StatusPill status="skipped" label="Archived" />;
  return <StatusPill status="succeeded" label="Active" />;
}
