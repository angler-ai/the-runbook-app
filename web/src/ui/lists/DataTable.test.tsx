// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { ReactNode } from 'react';
import { TablePreferenceScope } from './TablePreferenceScope';
import { useTablePreference } from './DataTable';

test('restores table preferences only for the original organization and user', () => {
  localStorage.clear();
  let scope: string | undefined = JSON.stringify(['org-a', 'user-a']);
  const { result, rerender } = renderHook(() => useTablePreference<string>('receipts.search', ''), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <TablePreferenceScope.Provider value={scope}>{children}</TablePreferenceScope.Provider>
    ),
  });
  act(() => result.current[1]('provider reference'));
  expect(result.current[0]).toBe('provider reference');
  for (const other of [
    undefined,
    JSON.stringify(['org-a', 'user-b']),
    JSON.stringify(['org-b', 'user-a']),
  ]) {
    scope = other;
    rerender();
    expect(result.current[0]).toBe('');
  }
  scope = JSON.stringify(['org-a', 'user-a']);
  rerender();
  expect(result.current[0]).toBe('provider reference');
});
