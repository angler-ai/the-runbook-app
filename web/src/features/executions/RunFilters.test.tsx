import { fireEvent, render, screen, act } from '@testing-library/react';
import { it, expect, vi } from 'vitest';
import { RunFilters } from './RunFilters';
vi.mock('../../api/hooks', () => ({
  useMe: () => ({ data: { org: { id: 'o' }, credential: { scopes: [] } } }),
  useDirectoryUsers: () => ({ data: [{ id: 'u', name: 'Ada' }] }),
}));
vi.mock('../admin/hooks', () => ({ useServiceTokens: () => ({ data: [] }) }));
it('shows names from links, warns on reversed dates and debounces text', () => {
  vi.useFakeTimers();
  try {
    const change = vi.fn();
    render(
      <RunFilters
        filters={{
          actor: 'human:u',
          from: '2026-02-02',
          to: '2026-01-01',
          statuses: [],
          tags: [],
          runbook: '',
        }}
        onFiltersChange={change}
      />,
    );
    expect(screen.getByText('Ada')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Through');
    const input = screen.getByLabelText('Search title or tags');
    for (const text of ['a', 'ab', 'abc']) fireEvent.change(input, { target: { value: text } });
    expect(change).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(350));
    expect(change).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'abc' }));
  } finally {
    vi.useRealTimers();
  }
});
