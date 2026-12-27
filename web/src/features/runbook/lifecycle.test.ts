import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { duplicateSource } from './lifecycle';

it('copies authoring references but drops all trigger declarations', () => {
  const source = `metadata: {id: original, title: Original}
spec:
  functions: {calc: './calc.ts'}
  triggers:
    schedule: [{id: nightly, cron: '* * * * *'}]
    webhook: [{id: deploy}]
  steps:
    - id: nested
      call: {runbook: child, version: 3}
`;
  const copy = parse(duplicateSource(source, 'other', 'Other'));
  expect(copy.metadata).toEqual({ id: 'other', title: 'Other' });
  expect(copy.spec.triggers).toBeUndefined();
  expect(copy.spec.steps).toEqual(parse(source).spec.steps);
  expect(copy.spec.functions).toEqual(parse(source).spec.functions);
});
it('rejects malformed drafts', () => {
  expect(() => duplicateSource('metadata: [', 'new', 'New')).toThrow();
});
