import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { AppLink, AppNavigation } from './AppLink';

it('uses the router for a page of this app and leaves another site to the browser', () => {
  const follow = vi.fn();
  render(
    <AppNavigation.Provider value={follow}>
      <AppLink href="/runs/1?tab=log#end">Run</AppLink>
      <AppLink href="https://example.com/runs/1">Elsewhere</AppLink>
    </AppNavigation.Provider>,
  );
  // fireEvent returns false when the click was taken from the browser.
  expect(fireEvent.click(screen.getByText('Run'))).toBe(false);
  expect(follow).toHaveBeenCalledExactlyOnceWith('/runs/1?tab=log#end');
  expect(fireEvent.click(screen.getByText('Elsewhere'))).toBe(true);
  expect(follow).toHaveBeenCalledOnce();
});
