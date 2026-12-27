import { expect, it } from 'vitest';
import { transferSource } from './transfer';
it('edits only pinned owners, task assignees and approval users without changing unrelated bytes', () => {
  const source = `metadata: { owners: [user:Sam, team:Sam] } # Sam
spec:
  inputs: {assignee: Sam}
  steps:
    - id: work
      assignee: Sam
      with: {assignee: Sam}
    - id: decide
      approval: {approvers: {users: [Sam], teams: [Sam]}}
`;
  expect(transferSource(source, ['Sam'], 'usr_new')).toBe(
    source
      .replace('user:Sam', 'user:usr_new')
      .replace('      assignee: Sam', '      assignee: usr_new')
      .replace('users: [Sam]', 'users: [usr_new]'),
  );
});
it('quotes names that would otherwise change the YAML structure', () => {
  expect(transferSource('metadata: {owners: [user:Sam]}', ['Sam'], 'Lee #2')).toBe(
    'metadata: {owners: ["user:Lee #2"]}',
  );
});
