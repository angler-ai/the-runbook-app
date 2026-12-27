import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterProvider,
} from '@tanstack/react-router';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { expect, it } from 'vitest';
import { server } from '../../test/msw/server';
import { SlackSection } from '../settings/SlackSection';
import { Schedules } from './Schedules';

it('confirms a pause and renders the returned state and history', async () => {
  const user = userEvent.setup();
  const path = '*/v1/projects/prod/schedules';
  const row = {
    runbook_id: 'rb_1',
    slug: 'deploy',
    runbook_title: 'Deploy check',
    schedule: true,
    trigger_id: 'nightly',
    paused: false,
    history: [{ at_ms: 123, retry_count: 2, execution_id: 'exe_1' }],
    next_at_ms: 1000,
    cron: '* * * * *',
    timezone: 'UTC',
  };
  let body: unknown;
  server.use(
    http.get(path, () => HttpResponse.json({ can_edit: true, items: [row] })),
    http.put(path, async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({
        can_edit: true,
        items: [{ ...row, paused: true, changed_by: 'Ada', changed_at_ms: 123 }],
      });
    }),
  );
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute({ component: () => <Schedules projectRef="prod" /> }),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole('link', { name: 'Deploy check' })).toHaveAttribute(
    'href',
    '/p/prod/runbooks/rb_1#triggers',
  );
  expect(screen.getAllByText(/Started late after 2 retries/).length).toBeGreaterThan(0);
  screen.getByRole('button', { name: 'Pause' }).focus();
  await user.keyboard('{Enter}');
  expect(body).toBeUndefined();
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Pause' }));
  expect(await screen.findByText(/Paused by Ada/)).toBeInTheDocument();
  expect(body).toEqual({ runbook_id: 'rb_1', trigger_id: 'nightly', paused: true });
  expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
  expect(screen.getAllByText('Run started')[0]).toHaveAttribute('href', '/x/exe_1');
});

it('saves Slack event choices without the webhook secret and explains test limits', async () => {
  const user = userEvent.setup();
  const path = '*/v1/projects/prod/slack';
  let body: unknown;
  server.use(
    http.get(path, () => HttpResponse.json({ configured: true })),
    http.put(path, async ({ request }) => {
      body = await request.json();
      return HttpResponse.json({ configured: true, muted_events: ['execution.completed'] });
    }),
    http.post(path + '/test', () =>
      HttpResponse.json({ code: 'slack.test_limited' }, { status: 429 }),
    ),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SlackSection projectRef="prod" />
    </QueryClientProvider>,
  );
  await screen.findByText(/A Slack webhook is configured/);
  await user.click(screen.getByRole('checkbox', { name: 'Failed runs' }));
  await user.click(screen.getByRole('button', { name: 'Save Slack settings' }));
  await screen.findByText('Slack setting saved.');
  expect(body).toEqual({ muted_events: ['execution.completed'] });
  await user.click(screen.getByRole('button', { name: 'Send a test message' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Wait a minute');
});
