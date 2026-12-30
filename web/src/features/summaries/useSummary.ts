import { hashKey, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiError } from '../../api/client';
import { useMe } from '../../api/hooks';
import { useSettings } from '../assistant/api';
import { savedSummary, summarize, type SummarySubject } from './api';

// As long as the server keeps a summary of a changing page. A dismissed
// summary stays away for the same time.
const KEEP_MS = 15 * 60_000;
const queryKey = (org: string, subject: SummarySubject) => ['summaries', org, subject];

type Request = { key: string; status: 'working' | 'ready' | 'failed'; error?: unknown };

/** One page's summary. Everything it returns belongs to the given subject only. */
export function useSummary(subject: SummarySubject) {
  const org = useMe().data?.org.id ?? '';
  const client = useQueryClient();
  const enabled = useSettings(org).data?.settings.summaries?.enabled === true;
  const saved = useQuery({
    queryKey: queryKey(org, subject),
    enabled,
    retry: false,
    staleTime: KEEP_MS,
    gcTime: KEEP_MS,
    // An open summary stays until the person refreshes or dismisses it.
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      try {
        return await savedSummary(org, subject, signal);
      } catch (error) {
        if (error instanceof ApiError && error.status < 500) return null;
        throw error;
      }
    },
  });

  const key = hashKey(queryKey(org, subject));
  const [last, setLast] = useState<Request>();
  const request = last?.key === key ? last : undefined;
  /** The page's button. Dismiss returns focus to it. */
  const buttonId = useId();
  const running = useRef<{ key: string; controller: AbortController }>(undefined);
  function cancel() {
    running.current?.controller.abort();
    running.current = undefined;
  }
  useEffect(
    () => () => {
      if (running.current?.key === key) running.current.controller.abort();
      // Coming back to this subject starts clean.
      setLast((last) => (last?.key === key ? undefined : last));
    },
    [key],
  );

  /** `next` is for a control that changes the subject and asks in one step. */
  async function start({ refresh = false, next = subject } = {}) {
    cancel();
    const target = queryKey(org, next);
    const key = hashKey(target);
    const controller = new AbortController();
    running.current = { key, controller };
    setLast({ key, status: 'working' });
    try {
      const summary = await summarize(org, next, refresh, controller.signal);
      // A slower read of the saved summary must not replace the new one.
      if (!controller.signal.aborted) await client.cancelQueries({ queryKey: target, exact: true });
      if (controller.signal.aborted) return;
      client.setQueryData(target, summary);
      setLast({ key, status: 'ready' });
    } catch (error) {
      if (controller.signal.aborted) return;
      setLast({ key, status: 'failed', error });
    }
  }
  function dismiss() {
    cancel();
    setLast(undefined);
    void client.cancelQueries({ queryKey: queryKey(org, subject), exact: true });
    client.setQueryData(queryKey(org, subject), null);
    document.getElementById(buttonId)?.focus();
  }
  return {
    buttonId,
    enabled,
    summary: saved.data ?? undefined,
    working: request?.status === 'working',
    ready: request?.status === 'ready',
    error: request?.status === 'failed' ? request.error : undefined,
    failed: request?.status === 'failed',
    start,
    dismiss,
  };
}
export type SummaryState = ReturnType<typeof useSummary>;
