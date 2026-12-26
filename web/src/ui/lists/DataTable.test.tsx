// @vitest-environment jsdom
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import type { ReactNode } from 'react';
import { TablePreferenceScope } from './TablePreferenceScope';
import { DataTable, useTablePreference } from './DataTable';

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

test('right-aligns numeric columns including sortable headers', () => {
  render(
    <DataTable
      label="Runs"
      columns={['Name', 'Time']}
      numericColumns={['Time']}
      rows={[{ id: 'r', cells: ['Checks', 32] }]}
    />,
  );
  expect(screen.getByRole('columnheader', { name: 'Time' })).toHaveClass('text-right');
  expect(screen.getByRole('cell', { name: '32' })).toHaveClass('text-right');
  expect(screen.getByRole('cell', { name: 'Checks' })).not.toHaveClass('text-right');
});

test.each([
  ['compact', '@max-[36rem]'],
  ['wide', '@max-[64rem]'],
  [undefined, 'max-md'],
] as const)(
  'keeps the sort selector and stacked rows at the same breakpoint (%s)',
  (layout, breakpoint) => {
    render(
      <DataTable
        label="Deliveries"
        stackAt={layout}
        columns={['Event', 'Attempts', 'Actions']}
        numericColumns={['Attempts']}
        unsortable={['Actions']}
        rows={[
          { id: 'a', cells: ['Created', 2, 'Edit'] },
          { id: 'b', cells: ['Closed', 1, 'View'] },
        ]}
      />,
    );
    const table = screen.getByRole('table');
    expect(table).toHaveClass(breakpoint + ':stacked-table');
    const sort = screen.getByRole('combobox', { name: 'Sort deliveries by column' });
    expect(sort.parentElement).toHaveClass('hidden', breakpoint + ':flex');
    expect(screen.queryByRole('option', { name: /Actions/ })).toBeNull();
    fireEvent.change(sort, { target: { value: 'Attempts' } });
    expect(screen.getAllByRole('cell')[0]).toHaveTextContent('Closed');
    expect(screen.getByRole('columnheader', { name: 'Attempts' })).toHaveAttribute(
      'aria-sort',
      'ascending',
    );
    expect(screen.getByRole('cell', { name: '2' })).toHaveAttribute('data-label', 'Attempts');
    expect(screen.getByRole('cell', { name: 'Created' })).not.toHaveAttribute('data-label');
    expect(screen.getByRole('cell', { name: 'Edit' })).not.toHaveAttribute('data-label');
  },
);
