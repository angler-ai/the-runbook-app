import { useCallback, useLayoutEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { stepHeadingId } from '../../ui/execution';
import type { RunView } from './views';

// Mount once per navigation, never refocus on a live document refresh.
export function StepLanding({
  id,
  view,
  fallback,
  actions,
}: {
  id: string;
  view: RunView;
  fallback: ReactNode;
  actions: ReactNode;
}) {
  const [host, setHost] = useState<HTMLElement | null>();
  const locate = useCallback(
    (node: HTMLSpanElement | null) => {
      if (!node) return;
      // A folded step, missing graph or omitted checklist container still needs a destination.
      const heading = document.getElementById(stepHeadingId(id));
      setHost(view === 'document' ? document.getElementById('document-actions-' + id) : heading);
    },
    [id, view],
  );
  useLayoutEffect(() => {
    if (host === undefined) return;
    const heading = document.getElementById(stepHeadingId(id));
    const focus = (initial = false) => {
      const form = document.getElementById('actions-' + id);
      const field =
        form?.querySelector<HTMLElement>('[data-approval-comment]:enabled') ??
        form?.querySelector<HTMLElement>(
          'textarea:enabled,input:enabled:not([type=hidden]),select:enabled,button:enabled',
        );
      if (!initial && !field) return false;
      const target = field ?? heading;
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: 'center' });
      return !!field;
    };
    if (focus(true)) return;
    // The actor brief and claimed instructions load after the step.
    const observer = new MutationObserver(() => {
      if (document.activeElement !== heading || focus()) observer.disconnect();
    });
    const root = heading?.closest('[data-slot="run-page"]');
    if (root) observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [host, id]);
  if (host === undefined) return <span hidden ref={locate} />;
  if (host === null) return fallback;
  return host && view === 'document' ? createPortal(actions, host) : null;
}
