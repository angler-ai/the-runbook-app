// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { OfflineBanner, SetupCard, VaultIdentityFingerprint, projectAllowed } from './presentation';
import { Checklist } from './Overview';
import { expectNoAxeViolations } from '../../test/axe';

afterEach(cleanup);
const group = {
  id: 'rg_1',
  name: 'Primary',
  kind: 'native' as const,
  all_projects: false,
  projects: ['p_1'],
};
const runner = {
  id: 'rn_1',
  group_id: group.id,
  kind: 'native' as const,
  name: 'Worker',
  status: 'ready',
  running: 1,
  capacity: 3,
  version: '1',
};

test('no_runner_shows_setup_card_to_admins_only', () => {
  const view = render(<SetupCard admin={false} />);
  expect(screen.queryByText('Set up a runner')).toBeNull();
  view.rerender(<SetupCard admin />);
  expect(screen.getByText('Set up a runner')).toBeVisible();
});

test('agents_nav_only_when_project_allowed', () => {
  const status = {
    status: 'offline' as const,
    install_id: 'ri_1',
    runners: [runner],
    groups: [group],
  };
  expect(projectAllowed(status, 'p_1')).toBe(true);
  expect(projectAllowed(status, 'p_2')).toBe(false);
  expect(projectAllowed(undefined, 'p_1')).toBe(false);
});

test('offline_banner_disables_edits', () => {
  render(
    <OfflineBanner offline>
      <button>Edit</button>
    </OfflineBanner>,
  );
  expect(screen.getByRole('status')).toHaveTextContent('Runner is offline');
  expect(screen.getByRole('button', { name: 'Edit' })).toBeDisabled();
});

test('incomplete setup stays expanded with links to fixes', async () => {
  const { container } = render(<Checklist online hasProject={false} />);
  expect(screen.getByRole('heading', { name: 'Setup checklist' })).toBeVisible();
  expect(screen.getByText('1 of 6 complete')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Setup complete' })).toBeNull();
  expect(screen.getByRole('link', { name: 'A model profile works' })).toHaveAttribute(
    'href',
    '/runner/models',
  );
  expect(screen.getByRole('link', { name: 'A project is allowed' })).toHaveAttribute(
    'href',
    '#runner-projects',
  );
  await expectNoAxeViolations(container);
});

test('checklist requires a verified model profile', () => {
  const { rerender } = render(<Checklist online profiles={[{ verified_at: null }]} hasProject />);
  const item = () => screen.getByRole('link', { name: 'A model profile works' }).closest('li');
  expect(item()).toHaveTextContent('To do');
  rerender(<Checklist online profiles={[{ verified_at: '2026-11-20T00:00:00Z' }]} hasProject />);
  expect(item()).toHaveTextContent('Done');
});

test('shows the SHA-256 fingerprint of the enrolled vault identity', async () => {
  const expected = '66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925';
  const digest = vi
    .fn()
    .mockResolvedValue(
      Uint8Array.from(expected.match(/../g)!, (pair) => parseInt(pair, 16)).buffer,
    );
  vi.stubGlobal('crypto', { subtle: { digest } });
  try {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <VaultIdentityFingerprint publicKey={'A'.repeat(43)} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(expected)).toBeVisible();
    expect(digest).toHaveBeenCalledWith('SHA-256', new Uint8Array(32));
  } finally {
    vi.unstubAllGlobals();
  }
});
