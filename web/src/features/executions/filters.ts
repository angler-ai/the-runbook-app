// Execution list filters, carried in the URL search params so a filtered
// list is a shareable link: ?status=waiting,running&runbook=post-deploy&tags=prod
import type { Schemas } from '../../api/client';

export type ExecutionStatus = Schemas['ExecutionStatus'];

interface Advanced {
  actor?: string;
  text?: string;
  trigger?: string;
  from?: string;
  to?: string;
}
function advanced(search: Advanced): Advanced {
  return Object.fromEntries(
    (['actor', 'text', 'trigger', 'from', 'to'] as const).flatMap((key) => {
      const value = search[key];
      if (typeof value !== 'string' || !value) return [];
      if (
        (key === 'from' || key === 'to') &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)))
      )
        return [];
      return [[key, value]];
    }),
  );
}
export interface ExecutionFilters extends Advanced {
  statuses: ExecutionStatus[];
  runbook: string;
  tags: string[];
}

export interface ExecutionSearch extends Advanced {
  status?: string;
  runbook?: string;
  tags?: string;
}

const STATUSES = new Set<string>([
  'queued',
  'running',
  'waiting',
  'paused',
  'succeeded',
  'failed',
  'cancelled',
]);

export function parseExecutionSearch(search: ExecutionSearch): ExecutionFilters {
  return {
    ...advanced(search),
    statuses: (search.status ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s): s is ExecutionStatus => STATUSES.has(s)),
    runbook: search.runbook ?? '',
    tags: (search.tags ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

export function toExecutionSearch(filters: ExecutionFilters): ExecutionSearch {
  return {
    ...advanced(filters),
    ...(filters.statuses.length ? { status: filters.statuses.join(',') } : {}),
    ...(filters.runbook ? { runbook: filters.runbook } : {}),
    ...(filters.tags.length ? { tags: filters.tags.join(',') } : {}),
  };
}

export function validateExecutionSearch(search: Record<string, unknown>): ExecutionSearch {
  return {
    ...advanced(search),
    ...(typeof search.status === 'string' ? { status: search.status } : {}),
    ...(typeof search.runbook === 'string' ? { runbook: search.runbook } : {}),
    ...(typeof search.tags === 'string' ? { tags: search.tags } : {}),
  };
}
