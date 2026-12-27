import { expect, test } from 'vitest';
import { authorLabel } from './names';

test('names who published or archived a runbook instead of showing the raw principal', () => {
  const nameOf = (id: string) => (id === 'usr_1' ? 'Ada' : id);
  expect(authorLabel('human:usr_1', nameOf)).toBe('Ada');
  expect(authorLabel('agent:usr_1', nameOf)).toBe('An agent for Ada');
  expect(authorLabel('agent:agt_9', nameOf)).toBe('An agent');
  expect(authorLabel('service:tok_9', nameOf)).toBe('A service token');
  expect(authorLabel('git-sync:tok_9', nameOf)).toBe('Git sync');
});
