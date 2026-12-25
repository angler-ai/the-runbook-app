import { fireEvent, render, screen } from '@testing-library/react';
import { test, expect } from 'vitest';
import { BarChart } from './BarChart';

test.each([0, 1, 31, 366])('renders %i buckets with a table alternative', async (n) => {
  const rows = Array.from({ length: n }, (_, i) => ({
    date: new Date(Date.UTC(2024, 0, i + 1)).toISOString().slice(0, 10),
    values: [i],
  }));
  render(<BarChart title="Runs" series={[{ label: 'Runs' }]} rows={rows} />);
  if (!n) {
    expect(screen.getByText(/No data/)).toBeVisible();
    return;
  }
  expect(screen.getAllByRole('button', { name: /2024-/ })).toHaveLength(n);
  expect(screen.queryByRole('list')).toBeNull();
  fireEvent.click(screen.getByText('Show data'));
  expect(await screen.findByRole('table', { name: 'Runs' })).toBeVisible();
});
test('stacked series show values on hover and keyboard focus', () => {
  const { container } = render(
    <BarChart
      title="Runs"
      series={[{ label: 'Passed' }, { label: 'Failed' }]}
      rows={[{ date: '2026-11-01', values: [3, 1] }]}
    />,
  );
  expect(container.querySelectorAll('svg g rect')).toHaveLength(2);
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
  const bar = screen.getByRole('button', { name: /2026-11-01/ });
  fireEvent.mouseEnter(bar);
  expect(screen.getByRole('tooltip')).toHaveTextContent('Failed 1');
  fireEvent.mouseLeave(bar);
  fireEvent.focus(bar);
  expect(screen.getByRole('tooltip')).toHaveTextContent('Passed 3');
});
