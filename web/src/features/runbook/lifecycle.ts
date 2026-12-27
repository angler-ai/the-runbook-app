import { isMap, parseDocument } from 'yaml';

export function duplicateSource(source: string, slug: string, title: string): string {
  const document = parseDocument(source);
  if (document.errors.length || !isMap(document.get('metadata')) || !isMap(document.get('spec'))) {
    throw new Error('Fix the source before duplicating this runbook.');
  }
  document.setIn(['metadata', 'id'], slug);
  document.setIn(['metadata', 'title'], title);
  document.deleteIn(['spec', 'triggers']);
  return document.toString();
}
