import { render, screen } from '@testing-library/react';
import { it, expect } from 'vitest';
import { Rows } from './presentation';

it.each([true, undefined] as const)(
  'uses console table styles and aligns counts and actions (table=%s)',
  (table) => {
    render(
      <Rows
        label="Tools"
        columns={['Count', 'Actions']}
        numericColumns={['Count']}
        rows={[{ id: 'item', cells: [3, 'Edit'] }]}
        table={table}
      />,
    );
    expect(screen.getAllByRole('rowgroup')[0]!.className).not.toContain('bg-surface-raised');
    for (const cell of [...screen.getAllByRole('columnheader'), ...screen.getAllByRole('cell')])
      expect(cell).toHaveClass('text-right', 'sm:px-4');
  },
);

it.each([true, undefined] as const)(
  'stacks long cells and avoids duplicate row and link labels (table=%s)',
  (table) => {
    render(
      <Rows
        label="Activity"
        columns={['Step', 'Cost', 'Reason', 'Evidence', 'Destination', 'Transcript']}
        numericColumns={['Cost']}
        table={table}
        rows={[
          {
            id: 'one',
            cells: ['Deploy', 3, 'Review', 'Log', 'Host', <a href="/transcript">Transcript</a>],
          },
        ]}
      />,
    );
    expect(screen.getByRole('table')).toHaveClass('max-md:stacked-table');
    for (const role of ['table', 'rowgroup', 'row', 'columnheader', 'cell'])
      for (const node of screen.getAllByRole(role)) expect(node).toHaveAttribute('role', role);
    const [title, cost, reason, evidence, destination, link] = screen.getAllByRole('cell');
    expect(title).not.toHaveAttribute('data-label');
    expect(link).not.toHaveAttribute('data-label');
    expect(cost).toHaveAttribute('data-label', 'Cost');
    for (const cell of [title, reason, evidence, destination])
      expect(cell).toHaveAttribute('data-wide');
    expect(cost).not.toHaveAttribute('data-wide');
  },
);
