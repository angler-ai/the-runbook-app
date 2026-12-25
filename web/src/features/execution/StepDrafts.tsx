import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { Schemas } from '../../api/client';
import type { MeView } from '../../api/hooks';
import type { FormDraft } from '../../ui/actions/OutputsForm';
import type { EvidenceUploadItem } from './evidence/EvidenceAttachment';
import { isEligibleToDecide } from './gating';
import type { RunDocument } from './overlay';
import { claimStillHeld, tabClaims } from './session';

interface Draft {
  summary?: string;
  verdict?: Schemas['Verdict'] | '';
  outputs?: FormDraft;
  evidence?: EvidenceUploadItem[];
  comment?: string;
}
type Claim = Schemas['ClaimRef'];
type Drafts = Map<string, { claim: Claim | undefined; draft: Draft }>;
function useDrafts() {
  return useState<Drafts>(() => new Map());
}
const Context = createContext<ReturnType<typeof useDrafts> | null>(null);
const sameClaim = (a?: Claim, b?: Claim) => a?.id === b?.id && a?.generation === b?.generation;

// Reconcile even when the current tab has no action forms mounted.
export function StepDrafts({
  doc,
  me,
  documentAt,
  active,
  children,
}: {
  doc: RunDocument;
  me: MeView | undefined;
  documentAt: number;
  active: boolean;
  children: ReactNode;
}) {
  const state = useDrafts();
  const [, setDrafts] = state;
  useEffect(() => {
    setDrafts((prev) => {
      if (!prev.size) return prev;
      const next = new Map(prev);
      for (const [id, { claim }] of prev) {
        const section = doc.sections.find((s) => s.step_run_id === id);
        const step = doc.header.steps.find((s) => s.id === id);
        if (
          !active ||
          !section ||
          !(claim
            ? sameClaim(claim, tabClaims.get(id)) &&
              claimStillHeld(claim, tabClaims.takenAt(id) ?? 0, section, step, documentAt)
            : isEligibleToDecide(section.approval, me))
        )
          next.delete(id);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [doc, documentAt, me, active, setDrafts]);
  return <Context.Provider value={state}>{children}</Context.Provider>;
}

export function useStepDraft(id: string, claim?: Claim) {
  const local = useDrafts();
  const [drafts, setDrafts] = useContext(Context) ?? local;
  const current = drafts.get(id);
  const draft = sameClaim(current?.claim, claim) ? (current?.draft ?? {}) : {};
  function patch(fields: Draft) {
    setDrafts((prev) => {
      const old = prev.get(id);
      const before = sameClaim(old?.claim, claim) ? old?.draft : undefined;
      return new Map(prev).set(id, { claim, draft: { ...before, ...fields } });
    });
  }
  function clear() {
    setDrafts((prev) => {
      if (!prev.has(id) || !sameClaim(prev.get(id)?.claim, claim)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  }
  return { draft, patch, clear };
}
