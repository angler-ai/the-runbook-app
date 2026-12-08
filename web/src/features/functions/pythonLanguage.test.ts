import * as monaco from 'monaco-editor/editor/editor.api.js';
import 'monaco-editor/languages/definitions/python/register.js';
import { expect, test } from 'vitest';
import { registerPythonLanguage } from './pythonLanguage';

registerPythonLanguage();

const sample = [
  'query = f"""{prelude}',
  'SELECT value, sample_n',
  'FROM (',
  '{select}',
  ') AS remeasured',
  'WHERE workspace_id = @ws',
  'LIMIT 1"""',
  'if "@run_timestamp" in query:',
  '    raise ValueError("x")',
].join('\n');

function tokenTypes(text: string, language: string) {
  return monaco.editor.tokenize(text, language).map((line) =>
    line.map((token) => token.type),
  );
}

test('keeps code after a triple-quoted f-string out of string tokens', () => {
  const lines = tokenTypes(sample, 'python');
  // The f-string body stays string tokens until the closing quotes.
  expect(lines[1]?.every((type) => type.includes('string'))).toBe(true);
  expect(lines[5]?.every((type) => type.includes('string') || type === '')).toBe(true);
  // Lines after the closing quotes are code again.
  expect(lines[7]).toContain('keyword.python');
  expect(lines[7]?.some((type) => type.includes('string'))).toBe(true);
  expect(lines[8]).toContain('keyword.python');
  expect(lines[8]).toContain('identifier.python');
});

test('keeps code after a triple-quoted single-quote f-string out of string tokens', () => {
  const source = ["x = f'''{a}", 'body', "'''", 'return x'].join('\n');
  const lines = tokenTypes(source, 'python');
  expect(lines[1]?.every((type) => type.includes('string'))).toBe(true);
  expect(lines[3]).toContain('keyword.python');
});
