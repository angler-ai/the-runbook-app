import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { RunnerNotices } from './Notices';

vi.mock('../../api/hooks', () => ({ useMe: () => ({ data: { org: { role: 'admin' } } }) }));
vi.mock('../context/OrgContext', () => ({
  useOrgContext: () => ({ projects: [{ id: 'p', title: 'Ops' }] }),
}));
vi.mock('./api', () => ({
  runnerQueryOptions: () => ({}),
  useRunnerStatus: () => ({ data: { runners: [{ id: 'r', group_id: 'g', name: 'Worker' }] } }),
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: {
      items: [
        { condition: 'offline', event_id: '1', subject: { scope: 'runner', id: 'r' } },
        {
          condition: 'budget_80',
          event_id: '2',
          subject: { scope: 'project', id: 'p', period: 'day' },
        },
        { condition: 'expiry', event_id: '3', label: '<key>\n' + 'x'.repeat(100) },
      ],
    },
  }),
}));
it('names each affected resource and links to its settings', () => {
  render(<RunnerNotices />);
  expect(screen.getByRole('list').parentElement).toHaveClass('p-4');
  expect(screen.getByRole('link', { name: /Worker/ }).getAttribute('href')).toBe(
    '/runner/g/overview#runner-heartbeat',
  );
  expect(screen.getByRole('link', { name: /Ops · Daily/ }).getAttribute('href')).toBe(
    '/runner/budgets',
  );
  expect(
    screen
      .getByRole('link', {
        name: '<key>' + 'x'.repeat(91) + ' · Credential expires within 14 days',
      })
      .getAttribute('href'),
  ).toBe('/runner/credentials');
});
