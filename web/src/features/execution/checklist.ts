// ONB-VIEW: model and derivation for the Checklist view of a run.
// Pure functions computing progress, "next up" ready/waiting items,
// and top-level sections (parallel groups, foreach, taken switch branch).
import type { DirectoryNames } from '../context/names';
import type { Outline, OutlineNode } from '../../ui/types';
import { isUserId } from '../../ui/execution/names';
import { fireTime, recipientsLabel } from '../home/model';
import {
  resolveRunSteps,
  type ResolvedStep,
  takenOverBy,
  type RunDocument,
  type Section as StepSection,
  type StepView,
} from './overlay';

export const STRUCTURAL_KINDS = new Set([
  'set',
  'end',
  'group',
  'parallel',
  'foreach',
  'loop',
  'switch',
]);

/** Count leaf steps that people, agents, signals or approvals complete. */
export function isLeafStep(kind?: string | null): boolean {
  return !kind || !STRUCTURAL_KINDS.has(kind);
}

export interface ChecklistProgress {
  done: number;
  total: number;
  skipped: number;
  cancelled: number;
}

export function computeChecklistProgress(items: ChecklistStepItem[]): ChecklistProgress {
  const progress = { done: 0, total: 0, skipped: 0, cancelled: 0 };
  for (const { status } of items) {
    if (status === 'skipped') {
      progress.skipped++;
      continue;
    }
    progress.total++;
    if (status === 'succeeded') progress.done++;
    if (status === 'cancelled') progress.cancelled++;
  }
  return progress;
}

export function waitingOnLabel(
  step?: StepView,
  section?: StepSection,
  node?: OutlineNode,
  names?: Pick<DirectoryNames, 'nameOf' | 'teamName'>,
): string {
  const nameOf = names?.nameOf ?? ((id: string) => id);
  const teamName = names?.teamName ?? ((ref: string) => ref);

  // 1. Approvals
  if (step?.kind === 'approval' || section?.kind === 'approval' || node?.kind === 'approval') {
    const recipients = section?.approval?.eligible_recipients ?? step?.eligible_recipients;
    let who = '';
    if (recipients && recipients.length > 0) {
      who = recipientsLabel(recipients, nameOf, teamName);
    } else if (node?.approval?.approvers && node.approval.approvers.length > 0) {
      who = node.approval.approvers
        .map((a) => {
          if (a.startsWith('team:')) return `team ${teamName(a.slice(5))}`;
          if (a.startsWith('user:')) return nameOf(a.slice(5));
          return a;
        })
        .join(', ');
    }
    return who ? `Needs approval from ${who}` : 'Needs approval';
  }

  // 2. Wait steps (signals or timers)
  if (step?.kind === 'wait' || section?.kind === 'wait' || node?.kind === 'wait') {
    const signal =
      step?.wait?.signal ?? (node?.wait?.kind === 'signal' ? node.wait.signal : undefined);
    if (signal) {
      return `Waiting for ${signal}`;
    }
    if (step?.wait?.until_ms != null) {
      return `Waiting for timer (${fireTime(step.wait.until_ms, Date.now())})`;
    }
    return 'Waiting for signal';
  }

  // 3. Tasks
  const status = section?.status ?? step?.status;
  const actor = section?.actor ?? step?.actor;

  // If claimed and working:
  if (status === 'claimed') {
    if (actor?.kind === 'agent') {
      return actor.name;
    }
    if (actor?.kind === 'human') {
      return nameOf(actor.user_id);
    }
  }

  // If not claimed or ready: check assignee first
  const recipients =
    step?.eligible_recipients && step.eligible_recipients.length > 0
      ? step.eligible_recipients
      : section?.assignee?.recipients && section.assignee.recipients.length > 0
        ? section.assignee.recipients
        : step?.assignees && step.assignees.length > 0
          ? step.assignees
          : undefined;
  if (recipients && recipients.length > 0) {
    return recipientsLabel(recipients, nameOf, teamName);
  }

  // Check assignee string (e.g. from section.assignee.to or outline node)
  const assigneeStr = section?.assignee?.to ?? node?.assignee;
  if (assigneeStr) {
    if (assigneeStr.startsWith('team:')) {
      return `team ${teamName(assigneeStr.slice(5))}`;
    }
    if (assigneeStr.startsWith('user:')) {
      return nameOf(assigneeStr.slice(5));
    }
    return assigneeStr;
  }

  // Check actor kind
  const actorKind = node?.actor ?? step?.actor_kind;
  if (actorKind === 'human') {
    return 'A person';
  }

  return 'Any agent';
}

export function whoCompleted(
  section?: StepSection,
  names?: Pick<DirectoryNames, 'nameOf' | 'teamName'>,
): string | null {
  if (!section) return null;
  const nameOf = names?.nameOf ?? ((id: string) => id);

  const taken = takenOverBy(section, nameOf);
  if (taken) {
    return `Taken over by ${taken}`;
  }
  if (section.actor?.kind === 'human') {
    return nameOf(section.actor.user_id);
  }
  if (section.actor?.kind === 'agent') {
    return section.actor.name;
  }
  if (section.outputs?.decided_by) {
    const by = String(section.outputs.decided_by);
    return `Approved by ${isUserId(by) ? nameOf(by) : by}`;
  }
  return null;
}

export function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export interface ChecklistStepItem {
  id: string;
  stepRunId: string;
  path: string;
  title: string;
  kind?: string;
  status: ResolvedStep['status'];
  verdict?: 'pass' | 'warn' | 'fail' | null;
  actor?: StepSection['actor'];
  assignee?: string;
  completedAtMs?: number | null;
  section?: StepSection;
  step?: StepView;
  node?: OutlineNode;
}

export type ChecklistSection =
  | { kind: 'empty'; title: string; label: string }
  | {
      kind: 'single';
      title: string;
      item: ChecklistStepItem;
    }
  | {
      kind: 'parallel';
      title: string;
      badge: 'Any order';
      items: ChecklistStepItem[];
    }
  | {
      kind: 'foreach';
      title: string;
      items: {
        key: string;
        label: string;
        steps: ChecklistStepItem[];
      }[];
    }
  | {
      kind: 'switch';
      title: string;
      branchLabel?: string;
      items: ChecklistStepItem[];
    }
  | {
      kind: 'group';
      title: string;
      items: ChecklistStepItem[];
    };

function makeStepItem(item: ResolvedStep, labels: string[] = []): ChecklistStepItem {
  const { record, node, path, status } = item;
  const section = record?.section;
  const id = node?.id ?? section?.step_run_id ?? path;
  return {
    id,
    stepRunId: section?.step_run_id ?? id,
    path,
    title: [...labels, item.title].join(' · '),
    kind: section?.kind ?? node?.kind,
    status,
    verdict: section?.verdict,
    actor: section?.actor,
    assignee: node?.assignee ?? section?.assignee?.to ?? undefined,
    completedAtMs: section?.completed_at_ms,
    section,
    step: record?.step,
    node,
  };
}

function leaves(items: ResolvedStep[], labels: string[] = []): ChecklistStepItem[] {
  return items.flatMap((item) => {
    if (item.untaken || item.empty) return [];
    if (isLeafStep(item.node?.kind ?? item.record?.section.kind))
      return [makeStepItem(item, labels)];
    if (item.iterations)
      return item.iterations.flatMap((it) => leaves(it.children, [...labels, it.label]));
    return leaves(item.children, labels);
  });
}

export function buildChecklistSections(
  doc: RunDocument,
  outline: Outline | null,
): ChecklistSection[] {
  const sections: ChecklistSection[] = [];
  for (const item of resolveRunSteps(outline, doc)) {
    const { title, node, iterations } = item;
    if (isLeafStep(node?.kind ?? item.record?.section.kind)) {
      sections.push({ kind: 'single', title, item: makeStepItem(item) });
    } else if (iterations) {
      sections.push({
        kind: 'foreach',
        title,
        items: iterations.map((it) => ({
          key: it.key,
          label: it.label,
          steps: leaves(it.children),
        })),
      });
    } else if (item.emptyBody) {
      sections.push({ kind: 'empty', title, label: item.emptyBody });
    } else {
      const items = leaves(item.children);
      if (!items.length) continue;
      if (node?.kind === 'parallel')
        sections.push({ kind: 'parallel', title, badge: 'Any order', items });
      else if (node?.kind === 'switch')
        sections.push({ kind: 'switch', title, branchLabel: item.branchLabel, items });
      else sections.push({ kind: 'group', title, items });
    }
  }
  return sections;
}

export function extractLeafItems(sections: ChecklistSection[]): ChecklistStepItem[] {
  const items: ChecklistStepItem[] = [];
  for (const s of sections) {
    if (s.kind === 'single') {
      items.push(s.item);
    } else if (s.kind === 'parallel' || s.kind === 'switch' || s.kind === 'group') {
      items.push(...s.items);
    } else if (s.kind === 'foreach') {
      for (const it of s.items) {
        items.push(...it.steps);
      }
    }
  }
  return items;
}
