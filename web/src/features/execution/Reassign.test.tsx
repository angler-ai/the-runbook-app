import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { Schemas } from '../../api/client';
import { Reassign } from './Reassign';
import { RUN_ID, stepRun } from './fixtures/runs';

it('distinguishes an agent reassignment from a personal one by the same sponsor', () => {
  const { section } = stepRun('inspect');
  const change: Schemas['Reassignment'] = {
    step_run_id: section.step_run_id,
    at_ms: 1,
    revision: 2,
    prior_revision: 1,
    directory_revision: 1,
    attempt: 1,
    by: 'Ada',
    from: [],
    to: { kind: 'user', reference: 'Riley' },
  };
  section.routing = {
    revision: 4,
    choices: [],
    history: [
      { ...change, agent: true },
      { ...change, revision: 3, prior_revision: 2, to: { kind: 'user', reference: 'Kim' } },
      {
        ...change,
        revision: 4,
        prior_revision: 3,
        agent: true,
        to: { kind: 'team', reference: 'team_1' },
      },
    ],
  };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Reassign
        section={section}
        executionId={RUN_ID}
        nameOf={(id) => id}
        teamName={() => 'support'}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByText('Agent for Ada reassigned to Riley')).toBeVisible();
  expect(screen.getByText('Agent for Ada reassigned to team support')).toBeVisible();
  expect(screen.getByText('Ada reassigned to Kim')).toBeVisible();
});
