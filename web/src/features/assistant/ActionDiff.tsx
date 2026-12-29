import { DiffView } from '../../ui/lists/DiffView';
import { sentenceCase } from '../runner/presentation';
import type { Action } from './types';

type Snapshot = Map<string, string>;
type Diff = NonNullable<Action['diff']>;

// The server counts UTF-8 bytes. Never split on a header inside the body of
// a file. For binary or unfamiliar encodings keep the original diff intact.
function files(text: string): Snapshot | undefined {
  const snapshot = new Map<string, string>();
  if (!text) return snapshot;
  const bytes = new TextEncoder().encode(text);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let offset = 0;
  function line() {
    const end = bytes.indexOf(10, offset);
    if (end < 0) return undefined;
    const result = decoder.decode(bytes.subarray(offset, end));
    offset = end + 1;
    return result;
  }
  const reference = line();
  if (!reference?.startsWith('Reference: ')) return;
  snapshot.set('Reference', reference.slice('Reference: '.length));
  while (offset < bytes.length) {
    if (line() !== '') return;
    const header = /^File: (.+) \((\d+) bytes\)$/.exec(line() ?? '');
    if (!header || snapshot.has(header[1]!)) return;
    const end = offset + Number(header[2]);
    if (bytes[end] !== 10) return;
    snapshot.set(header[1]!, decoder.decode(bytes.subarray(offset, end)));
    offset = end + 1;
  }
  return snapshot;
}

function settings(text: string): Snapshot | undefined {
  const values: unknown = JSON.parse(text || '{}');
  if (!values || Array.isArray(values) || typeof values !== 'object') return;
  return new Map(
    Object.entries(values).map(([key, value]) => [key, JSON.stringify(value, null, 2)]),
  );
}

function changes(tool: string, { before, after, language }: Diff) {
  const agent = language === 'json' && tool.endsWith('_runner_agent');
  const bundle = tool === 'push_skill' || tool === 'push_function';
  if (!agent && !bundle) return;
  if (tool === 'push_function' && !after.startsWith('Reference: ')) {
    const source = /^(.+\.(?:ts|py))\n([\s\S]*)$/;
    const a = before.match(source),
      b = after.match(source);
    if (!b || (before && !a) || (a && a[1] !== b[1] && a[2] === b[2])) {
      if (a && b && a[1] !== b[1]) return [{ label: a[1] + ' → ' + b[1], before, after }];
      return;
    }
    return [
      {
        label: !a ? b[1] + ' · Added' : a[1] === b[1] ? b[1]! : a[1] + ' → ' + b[1],
        before: a?.[2] ?? '',
        after: b[2]!,
      },
    ];
  }
  const parse = agent ? settings : files;
  try {
    const left = parse(before),
      right = parse(after);
    if (!left || !right) return;
    return [...new Set([...left.keys(), ...right.keys()])].flatMap((key) => {
      const previous = left.get(key),
        next = right.get(key);
      if (previous === next) return [];
      const suffix = previous === undefined ? ' · Added' : next === undefined ? ' · Removed' : '';
      return [
        {
          label: (agent ? sentenceCase(key) : key) + suffix,
          before: previous ?? '',
          after: next ?? '',
        },
      ];
    });
  } catch {
    return;
  }
}

export function ActionDiff({ tool, diff }: { tool: string; diff: Diff }) {
  const parts = changes(tool, diff);
  const rows = parts?.length ? parts : [{ ...diff, label: 'Changes' }];
  return (
    <>
      {rows.map(({ label, before, after }, i) =>
        !before && !after ? (
          <section
            key={i}
            aria-label={label}
            className="rounded-lg border border-border p-2 text-xs"
          >
            {label} · Empty file
          </section>
        ) : (
          <DiffView
            key={i}
            label={label}
            before={before}
            after={after}
            className="[&_pre]:max-h-64 [&_pre]:p-1.5"
          />
        ),
      )}
    </>
  );
}
