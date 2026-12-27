import { fireEvent, render, screen } from '@testing-library/react';
import { test, expect, vi } from 'vitest';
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

test('labels each month with its year when space allows and rounds the upper bound', () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      notify: (entries: unknown[]) => void;
      constructor(notify: (entries: unknown[]) => void) {
        this.notify = notify;
      }
      observe() {
        this.notify([{ contentRect: { width: 500 } }]);
      }
      disconnect() {}
    },
  );
  try {
    render(
      <BarChart
        monthly
        title="Costs"
        series={[{ label: 'Cost' }]}
        rows={['09', '10', '11', '12'].map((m) => ({ date: '2026-' + m + '-01', values: [123] }))}
      />,
    );
    for (const month of ['Sep', 'Oct', 'Nov', 'Dec'])
      expect(screen.getByText(month + ' 2026')).toBeVisible();
    expect(screen.getByText('200')).toBeVisible();
  } finally {
    vi.unstubAllGlobals();
  }
});

test('drops a tooltip when a filter removes that date from a sparse chart', () => {
  const chart = (values: number[]) => (
    <BarChart
      title="Options"
      series={[{ label: 'Passed' }]}
      rows={[
        { date: '2026-03-01', values },
        { date: '2026-03-02', values: [1] },
      ]}
    />
  );
  const { rerender } = render(chart([4]));
  fireEvent.mouseEnter(screen.getByRole('button', { name: /03-01/ }));
  expect(screen.getByRole('tooltip')).toHaveTextContent('Passed 4');
  rerender(chart([]));
  expect(screen.queryByRole('tooltip')).toBeNull();
  expect(screen.getByRole('button', { name: /03-02/ })).toHaveAttribute('tabindex', '0');
});
