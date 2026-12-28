// UI-3: the run page's model. Pure functions from a run's document (its
// header's step views and its sections, in runbook order) and the
// runbook's outline. All four tabs use resolveRunSteps to classify
// missing records, skipped groups, branches and iterations.
//
// Step paths (crates/runbook-core execution_document::path_of): a step's
// id, prefixed for each iteration it runs in: `rollout[us-east].deploy`
// (a foreach item key, escaped to [A-Za-z0-9_-] and %XX) and
// `settle#2.check` (a loop's iteration, from 1). Outline ids are unique in
// a runbook, so the last segment names the outline node.
import type { Schemas } from '../../api/client';
import type { Outline, OutlineBranch, OutlineNode } from '../../ui/types';
import type { GraphOverlay, NodeOverlay, RunState } from '../../ui/graph/overlay';
import { stepWaitingOn } from '../home/model';
import type { NameOf } from '../../ui/execution/names';

export type RunDocument = Schemas['ExecutionDocumentView'];
export type Section = Schemas['StepSection'];
export type StepView = Schemas['StepView'];

export interface Names {
  nameOf: NameOf;
  teamName: (reference: string) => string;
}

export interface ScopeEntry {
  /** The foreach or loop's outline id. */
  container: string;
  /** `us-east` for a foreach item, `#2` for a loop's second iteration. */
  key: string;
}

export interface PathSegment {
  id: string;
  key?: string;
}

/** `rollout[us-east].settle#2.check` → rollout/us-east, settle/#2, check. */
export function parseStepPath(path: string): PathSegment[] {
  return path.split('.').map((part) => {
    const item = /^(.*)\[([^\]]*)\]$/.exec(part);
    if (item) return { id: item[1] ?? part, key: item[2] ?? '' };
    const loop = /^(.*)#(\d+)$/.exec(part);
    if (loop) return { id: loop[1] ?? part, key: `#${loop[2]}` };
    return { id: part };
  });
}

/** A foreach item key as written (`us%2Deast` → `us-east`); a loop key as `2`. */
export function keyLabel(key: string): string {
  if (key.startsWith('#')) return key.slice(1);
  try {
    return decodeURIComponent(key);
  } catch {
    return key;
  }
}

/**
 * A foreach iteration's name. Without `key:` the key is the item's index,
 * so the name is the item (from the view's `labels`), or none when the
 * labels do not say. With `key:` the key is the name, digits or not.
 */
export function iterationName(
  key: string,
  labels: readonly string[] | undefined,
  keyed: boolean,
): string | undefined {
  if (!keyed && /^\d+$/.test(key)) return labels?.[Number(key)];
  return keyLabel(key);
}

/** The foreach steps whose iterations are keyed by `key:` (not by index). */
export function keyedForeaches(outline: Outline | null): ReadonlySet<string> {
  const keyed = new Set<string>();
  const walk = (nodes: readonly OutlineNode[]) => {
    for (const node of nodes) {
      if (node.kind === 'foreach' && node.foreach?.key) keyed.add(node.id);
      walk(node.children ?? []);
      for (const branch of node.branches ?? []) walk(branch.children);
    }
  };
  if (outline) {
    walk(outline.steps);
    walk(outline.finally);
  }
  return keyed;
}

export interface RunRecord {
  path: string;
  nodeId: string;
  scope: ScopeEntry[];
  section: Section;
  step?: StepView;
  /** Position in the document (runbook order). */
  order: number;
  /** The iterations it runs in, by name: `us-east`, `attempt 2`. */
  scopeNames: string[];
}

/**
 * Every step run in the document, with its outline node and iteration
 * scope. `keyed` names the foreach steps with a `key:` (from the outline).
 */
export function indexRecords(
  doc: RunDocument,
  keyed: ReadonlySet<string> = new Set(),
): RunRecord[] {
  const steps = new Map(doc.header.steps.map((step) => [step.id, step]));
  const records: RunRecord[] = doc.sections.map((section, order) => {
    const segments = parseStepPath(section.path);
    const last = segments[segments.length - 1];
    const scope = segments
      .slice(0, -1)
      .filter((s): s is Required<PathSegment> => s.key !== undefined)
      .map((s) => ({ container: s.id, key: s.key }));
    const step = steps.get(section.step_run_id);
    return {
      path: section.path,
      nodeId: last?.id ?? section.path,
      scope,
      section,
      ...(step ? { step } : {}),
      order,
      scopeNames: [],
    };
  });
  // Name each iteration from its container's record (a foreach's labels).
  for (const record of records) {
    record.scopeNames = record.scope.map((entry, i) => {
      if (entry.key.startsWith('#')) return `attempt ${keyLabel(entry.key)}`;
      const container = records.find(
        (r) => r.nodeId === entry.container && sameScope(r.scope, record.scope.slice(0, i)),
      );
      return (
        iterationName(entry.key, container?.step?.iterations?.labels, keyed.has(entry.container)) ??
        `item ${Number(entry.key) + 1}`
      );
    });
  }
  return records;
}

function sameScope(a: readonly ScopeEntry[], b: readonly ScopeEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, i) => entry.container === b[i]?.container && entry.key === b[i]?.key)
  );
}

function startsWith(scope: readonly ScopeEntry[], prefix: readonly ScopeEntry[]): boolean {
  return prefix.every(
    (entry, i) => entry.container === scope[i]?.container && entry.key === scope[i]?.key,
  );
}

/** A container's iteration keys under `outer`, in iteration order. */
export function iterationKeys(
  records: readonly RunRecord[],
  containerId: string,
  outer: readonly ScopeEntry[],
): string[] {
  const keys: string[] = [];
  for (const record of records) {
    if (record.scope.length <= outer.length || !startsWith(record.scope, outer)) continue;
    const next = record.scope[outer.length];
    if (next?.container === containerId && !keys.includes(next.key)) keys.push(next.key);
  }
  return keys;
}

const OPEN = new Set(['ready', 'claimed', 'waiting']);
const TERMINAL_RUN = new Set(['succeeded', 'failed', 'cancelled']);
const CONTAINER_KINDS = new Set(['group', 'parallel', 'foreach', 'loop', 'switch']);

function isOpenLeaf(record: RunRecord): boolean {
  return OPEN.has(record.section.status) && !CONTAINER_KINDS.has(record.section.kind ?? '');
}

/**
 * The iteration a container shows by default: the one holding the first
 * open step, else the latest.
 */
export function defaultIteration(
  records: readonly RunRecord[],
  containerId: string,
  outer: readonly ScopeEntry[],
): string | undefined {
  const keys = iterationKeys(records, containerId, outer);
  const open = records.find(
    (r) =>
      isOpenLeaf(r) &&
      r.scope.length > outer.length &&
      startsWith(r.scope, outer) &&
      r.scope[outer.length]?.container === containerId,
  );
  return open?.scope[outer.length]?.key ?? keys[keys.length - 1];
}

/** Which branch of a switch was taken: the view's `branch`, else what ran. */
export function takenBranch(
  node: OutlineNode,
  record: RunRecord | undefined,
  records: readonly RunRecord[],
  scope: readonly ScopeEntry[],
): OutlineBranch | undefined {
  const branches = node.branches ?? [];
  const choice = record?.step?.branch;
  if (choice) {
    if (choice.kind === 'default') return branches.find((b) => b.kind === 'default');
    return branches.filter((b) => b.kind === 'case' || b.kind === undefined)[choice.index];
  }
  // An older server: the branch with a step that left `pending`.
  const ran = (nodes: OutlineNode[]): boolean =>
    nodes.some(
      (n) =>
        records.some(
          (r) => r.nodeId === n.id && sameScope(r.scope, scope) && r.section.status !== 'pending',
        ) ||
        ran(n.children ?? []) ||
        (n.branches ?? []).some((b) => ran(b.children)),
    );
  return branches.find((b) => ran(b.children));
}

const STATE_LABELS: Record<RunState, string> = {
  pending: 'Pending',
  not_run: 'Not run',
  ready: 'Ready',
  running: 'Running',
  waiting: 'Waiting',
  succeeded: 'Succeeded',
  failed: 'Failed',
  skipped: 'Skipped',
  cancelled: 'Cancelled',
  timed_out: 'Timed out',
  expired: 'Expired',
};

/** A step run's state as the graph shows it. */
export function runState(section: Pick<Section, 'status' | 'kind'>): RunState {
  if (section.status === 'claimed') return 'running';
  // The engine keeps a container `ready` while its children run.
  if (section.status === 'ready' && CONTAINER_KINDS.has(section.kind ?? '')) return 'running';
  return section.status;
}

/** The actor shown for a step in the live graph and its details panel. */
export function stepActor(record: RunRecord | undefined): Section['actor'] {
  const actor = record?.section.actor;
  const runner = record?.step?.runner;
  // The runner target also appears on the view before a runner works the step.
  if (actor?.kind !== 'agent' || !actor.principal_id.startsWith('runner:') || !runner) return actor;
  const model =
    record?.section.kind === 'approval'
      ? (actor.model ?? runner.model)
      : (runner.model ?? actor.model);
  return { ...actor, name: runner.agent_name, model: model ?? null };
}

export function actorOf(actor: Section['actor'], nameOf: NameOf): NodeOverlay['actor'] | undefined {
  if (!actor) return undefined;
  if (actor.kind === 'agent')
    return { kind: 'agent', label: actor.model ? `${actor.name} · ${actor.model}` : actor.name };
  if (actor.kind === 'human') return { kind: 'human', label: nameOf(actor.user_id) };
  return undefined;
}

/** LANG7: who took an agent step over, from the run document's section. */
export function takenOverBy(section: Section | undefined, nameOf: NameOf): string | undefined {
  const by = section?.taken_over?.by;
  if (!by) return undefined;
  return by.kind === 'human' ? nameOf(by.user_id) : by.kind === 'agent' ? by.name : 'The system';
}

export type Selection = Readonly<Record<string, string>>;

export function hasEnded(header: RunDocument['header']): boolean {
  return header.phase === 'completed' || TERMINAL_RUN.has(header.status);
}

export type DisplayStatus = Section['status'] | 'not_run';

interface StepContext {
  skippedWith?: string;
  empty?: 'No items' | 'No iterations';
  untaken?: string;
  lane?: 'catch' | 'finally';
}

export interface ResolvedStep extends StepContext {
  node?: OutlineNode;
  record?: RunRecord;
  path: string;
  title: string;
  status: DisplayStatus;
  children: ResolvedStep[];
  branchLabel?: string;
  defaultKey?: string;
  iterations?: { key: string; label: string; name?: string; children: ResolvedStep[] }[];
  emptyBody?: StepContext['empty'];
}

/** Only materialized steps have run IDs. Keep inferred states out of API
 * records and action targets. A timeout ends the run as failed. */
function displayStatus(
  header: RunDocument['header'],
  record: RunRecord | undefined,
  ctx: StepContext,
): DisplayStatus {
  const status = record?.section.status ?? 'pending';
  if (status !== 'pending') return status;
  if (ctx.skippedWith || ctx.empty || ctx.untaken || header.status === 'succeeded')
    return 'skipped';
  return hasEnded(header) ? 'not_run' : 'pending';
}

/** Resolve every outline node in its own iteration scope once, for all four tabs. */
export function resolveRunSteps(outline: Outline | null, doc: RunDocument): ResolvedStep[] {
  const records = indexRecords(doc, keyedForeaches(outline));
  // IDs are unique within an iteration. Ignore non-iteration path prefixes
  // from older documents when matching a section to its declaration.
  const byScope = new Map(
    records.map((record) => [JSON.stringify([record.nodeId, record.scope]), record]),
  );
  const used = new Set<RunRecord>();
  const walk = (list: OutlineNode[], scope: ScopeEntry[], ctx: StepContext): ResolvedStep[] =>
    list.map((node) => {
      const record = byScope.get(JSON.stringify([node.id, scope]));
      if (record) used.add(record);
      const status = displayStatus(doc.header, record, ctx);
      const title = record?.section.title || node.title || node.id;
      const prefix = scope
        .map(
          ({ container, key }) => container + (key.startsWith('#') ? key : '[' + key + ']') + '.',
        )
        .join('');
      const item: ResolvedStep = {
        ...ctx,
        node,
        record,
        title,
        path: record?.path ?? prefix + node.id,
        status,
        children: [],
      };
      const inner = status === 'skipped' && !ctx.skippedWith ? { ...ctx, skippedWith: title } : ctx;
      if (node.kind === 'foreach' || node.kind === 'loop') {
        const keys = iterationKeys(records, node.id, scope);
        const foreach = node.kind === 'foreach';
        const total = foreach
          ? (record?.step?.iterations?.total ?? keys.length)
          : (node.loop?.maxIterations ?? keys.length);
        const noun = foreach ? (node.foreach?.as ?? 'item') : 'attempt';
        if (keys.length) {
          item.defaultKey = defaultIteration(records, node.id, scope);
          item.iterations = keys.map((key, i) => {
            const name = foreach
              ? iterationName(key, record?.step?.iterations?.labels, Boolean(node.foreach?.key))
              : undefined;
            const count = `${i + 1} of ${total}`;
            return {
              key,
              name,
              label: `${capitalize(noun)} ${name ? `${name} (${count})` : count}`,
              children: walk(node.children ?? [], [...scope, { container: node.id, key }], inner),
            };
          });
        } else {
          // Keep the template for the graph and document, without inventing an item.
          if (
            status === 'succeeded' ||
            (status !== 'skipped' && record?.step?.iterations?.total === 0)
          ) {
            item.emptyBody = foreach ? 'No items' : 'No iterations';
          }
          item.children = walk(
            node.children ?? [],
            scope,
            item.emptyBody ? { ...inner, empty: item.emptyBody } : inner,
          );
        }
      } else {
        item.children = walk(node.children ?? [], scope, inner);
        const taken =
          node.kind === 'switch' ? takenBranch(node, record, records, scope) : undefined;
        item.branchLabel = taken?.label;
        for (const branch of node.branches ?? []) {
          const next = { ...inner };
          if (taken && branch !== taken)
            next.untaken = branch.kind === 'default' ? 'default' : branch.label;
          if (branch.kind === 'catch' || branch.kind === 'finally') next.lane = branch.kind;
          item.children.push(...walk(branch.children, scope, next));
        }
      }
      return item;
    });
  const items = outline
    ? [...walk(outline.steps, [], {}), ...walk(outline.finally, [], { lane: 'finally' })]
    : [];
  // Preserve actual sections when the outline is unavailable or differs.
  for (const record of records) {
    if (!used.has(record))
      items.push({
        record,
        title: record.section.title || record.path,
        path: record.path,
        status: displayStatus(doc.header, record, {}),
        children: [],
      });
  }
  return items;
}

export function flattenRunSteps(items: ResolvedStep[]): ResolvedStep[] {
  return items.flatMap((item) => [
    item,
    ...flattenRunSteps(item.children),
    ...(item.iterations ?? []).flatMap((it) => flattenRunSteps(it.children)),
  ]);
}

export interface RunOverlay extends GraphOverlay {
  nodes: Map<string, NodeOverlay>;
  /** The record each outline node shows (for the side panel). */
  records: ReadonlyMap<string, RunRecord>;
  /** The run's current step (first open leaf in runbook order). */
  currentId?: string;
}

export interface OverlayOptions {
  selection?: Selection;
  names: Names;
  /** The clock a timer wait's label reads ("Timer · 09:00"); defaults to now. */
  now?: number;
}

/** The overlay for every outline node, with the given iterations picked. */
export function buildOverlay(
  outline: Outline,
  doc: RunDocument,
  { selection = {}, names, now = Date.now() }: OverlayOptions,
): RunOverlay {
  const nodes = new Map<string, NodeOverlay>();
  const shown = new Map<string, RunRecord>();
  let currentId: string | undefined;
  const visit = (items: ResolvedStep[]) => {
    for (const item of items) {
      const { node, record, iterations } = item;
      if (!node) continue;
      if (record) shown.set(node.id, record);
      const overlay = nodeOverlay(item, names, now);
      if (record && !currentId && isOpenLeaf(record)) {
        currentId = node.id;
        overlay.current = true;
      }
      nodes.set(node.id, overlay);
      if (item.emptyBody) overlay.note ??= item.emptyBody;
      if (iterations) {
        const picked =
          iterations.find((it) => it.key === selection[node.id]) ??
          iterations.find((it) => it.key === item.defaultKey) ??
          iterations[iterations.length - 1]!;
        const index = iterations.indexOf(picked);
        const total =
          node.kind === 'foreach'
            ? (record?.step?.iterations?.total ?? iterations.length)
            : (node.loop?.maxIterations ?? iterations.length);
        const noun = node.kind === 'foreach' ? (node.foreach?.as ?? 'item') : 'attempt';
        overlay.iteration = {
          label: `${noun} ${index + 1} of ${total}`,
          ...(picked.name ? { detail: picked.name } : {}),
          index,
          keys: iterations.map((it) => it.key),
        };
        visit(picked.children);
      } else visit(item.children);
    }
  };
  visit(resolveRunSteps(outline, doc));
  return { nodes, records: shown, ...(currentId ? { currentId } : {}) };
}

function nodeOverlay(item: ResolvedStep, names: Names, now: number): NodeOverlay {
  const { record, status } = item;
  const section = record?.section;
  const state: RunState =
    status === 'not_run' ? status : runState({ status, kind: item.node?.kind ?? section?.kind });
  const overlay: NodeOverlay = {
    state,
    stateLabel: STATE_LABELS[state],
    ran: !!section && section.status !== 'pending',
  };
  if (section?.title) overlay.title = section.title;
  if (section?.verdict) overlay.verdict = section.verdict;
  const actor = actorOf(stepActor(record), names.nameOf);
  if (actor) overlay.actor = actor;
  const taken = takenOverBy(section, names.nameOf);
  if (taken) overlay.takenOverBy = taken;
  if (section?.followup) {
    const escalatedTo = (section.followup.escalated_to ?? [])
      .map((recipient) =>
        recipient.kind === 'user'
          ? names.nameOf(recipient.reference)
          : `team ${names.teamName(recipient.reference)}`,
      )
      .join(', ');
    overlay.followup = {
      remindersSent: section.followup.reminders_sent,
      escalated: section.followup.escalated,
      ...(escalatedTo ? { escalatedTo } : {}),
    };
  }
  if (record?.section.copied_from) overlay.note = 'Copied from an earlier run';
  if (record?.step && record.step.attempt > 1) overlay.attempt = record.step.attempt;
  if (record?.step?.call?.child_execution_id && record.step.call.started) {
    overlay.child = {
      href: `/x/${record.step.call.child_execution_id}`,
      label: 'Child run',
    };
  }

  if (record && isOpenLeaf(record) && record.step) {
    const title = record.section.title || record.path;
    const wait = stepWaitingOn(record.step, record.section, title, names, now);
    if (wait) overlay.badge = { kind: wait.kind, label: wait.label, title: `${title}` };
  }

  if (state === 'skipped') {
    overlay.dimmed = true;
    if (item.empty) {
      overlay.stateLabel = item.empty;
      overlay.note = item.empty === 'No items' ? 'The list was empty' : 'No iteration ran';
    } else if (item.untaken) {
      overlay.stateLabel = 'Not taken';
      overlay.note = 'Branch not taken';
    } else if (item.skippedWith) {
      overlay.note = 'Skipped with ' + item.skippedWith;
    } else {
      overlay.note =
        record?.step?.skip_reason === 'condition'
          ? 'Skipped: condition false'
          : actor
            ? 'Skipped by ' + actor.label
            : 'Skipped';
    }
  } else if (state === 'pending' && item.lane) {
    overlay.dimmed = true;
    overlay.note = item.lane === 'catch' ? 'Runs if something fails' : 'Runs at the end';
  } else if (state === 'not_run' || (state === 'cancelled' && !section?.actor)) {
    overlay.dimmed = true;
  }
  return overlay;
}

// ---- The Document view

export type DocItem =
  | { kind: 'step'; record: RunRecord; node?: OutlineNode; depth: number; children: DocItem[] }
  | { kind: 'iteration'; key: string; label: string; depth: number; children: DocItem[] }
  | {
      kind: 'folded';
      /**
       * Why these fold: skipped by a condition (or inside a skipped step),
       * not taken, not reached yet, never reached, or a foreach or loop
       * body that had no iteration.
       */
      reason: 'skipped' | 'untaken' | 'upcoming' | 'unreached' | 'empty';
      titles: string[];
      /** A switch case's condition, for "not taken". */
      branch?: string;
      depth: number;
    };

function foldReason(item: ResolvedStep): Extract<DocItem, { kind: 'folded' }>['reason'] | null {
  if (item.status === 'pending') return 'upcoming';
  if (item.status === 'not_run') return 'unreached';
  if (item.status !== 'skipped') return null;
  if (item.empty) return 'empty';
  if (item.untaken) return 'untaken';
  // Keep an actor's explanation visible.
  if (item.record?.section.status === 'skipped' && item.record.step?.skip_reason !== 'condition')
    return null;
  return 'skipped';
}

export function documentItems(outline: Outline | null, doc: RunDocument): DocItem[] {
  const walk = (list: ResolvedStep[], depth: number): DocItem[] => {
    const items: DocItem[] = [];
    for (const item of list) {
      const { record, node, iterations } = item;
      const reason = foldReason(item);
      if (reason) {
        const branch = item.untaken;
        const last = items[items.length - 1];
        if (node && last?.kind === 'folded' && last.reason === reason && last.branch === branch) {
          last.titles.push(item.title);
        } else items.push({ kind: 'folded', reason, titles: [item.title], branch, depth });
      } else if (record) {
        const children: DocItem[] = iterations
          ? iterations.map((it) => ({
              kind: 'iteration',
              key: it.key,
              label: it.label,
              depth: depth + 1,
              children: walk(it.children, depth + 2),
            }))
          : walk(item.children, depth + 1);
        items.push({
          kind: 'step',
          record,
          node,
          depth: node ? depth : record.scope.length,
          children,
        });
      }
    }
    return items;
  };
  const steps = resolveRunSteps(outline, doc);
  const end = steps.findIndex((item) => item.lane === 'finally');
  if (end === -1) return walk(steps, 0);
  return [...walk(steps.slice(0, end), 0), ...walk(steps.slice(end), 0)];
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// ---- The outcome line

export interface Outcome {
  /** "Succeeded in 4m 12s", "Running for 3m". */
  headline: string;
  /** "6 of 6 checks passed", "4 of 6 checks passed · 1 warned · 1 failed". */
  checks?: string;
}

/** Elapsed time: `45s`, `4m 12s`, `1h 05m`, `2d 3h`. */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

const RUN_WORDS: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  waiting: 'Waiting',
  paused: 'Paused',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export function outcomeOf(doc: RunDocument, now: number): Outcome {
  const header = doc.header;
  const start = header.started_at_ms ?? header.created_at_ms ?? null;
  const end = header.completed_at_ms ?? null;
  const word = RUN_WORDS[header.status] ?? header.status;
  let headline = word;
  if (start != null && end != null) headline = `${word} in ${duration(end - start)}`;
  else if (start != null && header.status !== 'queued')
    headline = `${word} · ${duration(now - start)} so far`;
  const checks = doc.sections.filter((s) => s.verdict && !CONTAINER_KINDS.has(s.kind ?? ''));
  if (checks.length === 0) return { headline };
  const pass = checks.filter((s) => s.verdict === 'pass').length;
  const warn = checks.filter((s) => s.verdict === 'warn').length;
  const fail = checks.filter((s) => s.verdict === 'fail').length;
  const parts = [`${pass} of ${checks.length} ${checks.length === 1 ? 'check' : 'checks'} passed`];
  if (warn) parts.push(`${warn} warned`);
  if (fail) parts.push(`${fail} failed`);
  return { headline, checks: parts.join(' · ') };
}

/** Who worked on the run: agents (with model) and people, in first-seen order. */
export function participants(doc: RunDocument, nameOf: NameOf): string[] {
  const seen: string[] = [];
  for (const section of doc.sections) {
    const actor = actorOf(section.actor, nameOf);
    if (actor && !seen.includes(actor.label)) seen.push(actor.label);
  }
  return seen;
}
