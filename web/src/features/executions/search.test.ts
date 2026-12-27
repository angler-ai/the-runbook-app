import { expect, it } from 'vitest';
import { parseExecutionSearch, toExecutionSearch, validateExecutionSearch } from './filters';
it('keeps advanced filters in a shared link', () => {
  const search = {
    actor: 'user:123',
    text: 'deploy',
    trigger: 'schedule',
    from: '2026-01-01',
    to: '2026-01-02',
  };
  expect(toExecutionSearch(parseExecutionSearch(validateExecutionSearch(search)))).toEqual(search);
});
