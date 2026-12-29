import { KIND_LABELS } from '../ui/graph/labels';
import type { OutlineNodeKind } from '../ui/types';

export interface Step {
  id: string;
  title: string;
  kind: OutlineNodeKind;
  executor: string;
  needs: string[];
  condition?: string;
  change?: 'added' | 'changed' | 'removed';
}
export interface Graph {
  title: string;
  version?: number;
  href?: string;
  runbook_id?: string;
  valid: boolean;
  nodes: Step[];
  edges: { from: string; to: string; label?: string }[];
  problems: { step_id?: string; message: string }[];
}

const text = (v: unknown) => typeof v === 'string';
const optional = (v: unknown) => v === undefined || text(v);
function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object';
}

// Validate before passing host data to the layout or to React, including
// every optional renderable field. IDs never become DOM IDs or object keys.
export function isGraph(g: unknown): g is Graph {
  if (
    !object(g) ||
    !text(g.title) ||
    typeof g.valid !== 'boolean' ||
    !optional(g.href) ||
    !optional(g.runbook_id) ||
    (g.version !== undefined && !Number.isSafeInteger(g.version)) ||
    !Array.isArray(g.nodes) ||
    !Array.isArray(g.edges) ||
    !Array.isArray(g.problems)
  )
    return false;
  const ids = new Set<string>();
  for (const n of g.nodes) {
    if (
      !object(n) ||
      !text(n.id) ||
      ids.has(n.id) ||
      !text(n.title) ||
      !text(n.kind) ||
      !Object.hasOwn(KIND_LABELS, n.kind) ||
      !text(n.executor) ||
      !optional(n.condition) ||
      !Array.isArray(n.needs) ||
      !n.needs.every(text) ||
      (n.change !== undefined &&
        n.change !== 'added' &&
        n.change !== 'changed' &&
        n.change !== 'removed')
    )
      return false;
    ids.add(n.id);
  }
  return (
    g.edges.every(
      (e) =>
        object(e) &&
        text(e.from) &&
        ids.has(e.from) &&
        text(e.to) &&
        ids.has(e.to) &&
        optional(e.label),
    ) && g.problems.every((p) => object(p) && text(p.message) && optional(p.step_id))
  );
}
