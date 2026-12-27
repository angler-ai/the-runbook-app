import { isScalar, isSeq, parseDocument } from 'yaml';

// Only edit recipient scalars. Re-serializing a whole document could change
// formatting, comments or unrelated inputs. Fail closed on aliases.
export function transferSource(source: string, names: string[], successor: string) {
  const doc = parseDocument(source);
  if (doc.errors.length) throw Error('Invalid source');
  const edits: { start: number; end: number; value: string }[] = [];
  type Path = (string | number)[];
  function recipient(path: Path) {
    const node = doc.getIn(path, true);
    if (!isScalar(node) || !node.range || typeof node.value !== 'string') return;
    const prefix = node.value.startsWith('user:') ? 'user:' : '';
    if (!names.includes(node.value.slice(prefix.length))) return;
    if (node.anchor) throw Error('Shared recipient');
    edits.push({ start: node.range[0], end: node.range[1], value: prefix + successor });
  }
  function each(path: Path, visit: (path: Path) => void) {
    const list = doc.getIn(path, true);
    if (isSeq(list)) list.items.forEach((_, index) => visit([...path, index]));
  }
  function steps(path: Path) {
    each(path, (step) => {
      recipient([...step, 'assignee']);
      each([...step, 'approval', 'approvers', 'users'], recipient);
      for (const key of ['steps', 'parallel', 'catch', 'finally']) steps([...step, key]);
      for (const key of ['foreach', 'loop']) steps([...step, key, 'steps']);
      each([...step, 'switch', 'cases'], (branch) => steps([...branch, 'steps']));
      steps([...step, 'switch', 'default', 'steps']);
    });
  }
  each(['metadata', 'owners'], recipient);
  steps(['spec', 'steps']);
  steps(['spec', 'finally']);
  if (!edits.length) throw Error('No direct references');
  for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) {
    const plain =
      /^(user:)?[a-z_][a-z0-9_.@-]*$/i.test(value) && !/^(true|false|null)$/i.test(value);
    const scalar =
      plain && source[start] !== "'" && source[start] !== '"' ? value : JSON.stringify(value);
    source = source.slice(0, start) + scalar + source.slice(end);
  }
  return source;
}
