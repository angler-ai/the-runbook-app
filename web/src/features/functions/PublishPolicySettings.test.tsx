// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, expect, test } from 'vitest';
import { endSession } from '../../api/session-end';
import { sessionStore } from '../../api/token-store';
import { server } from '../../test/msw/server';
import * as fixture from '../../../e2e/runner/fixtures';
import { PublishPolicySettings } from './PublishPolicySettings';

afterEach(() => {
  endSession();
});

function renderPolicy(policy: Record<string, unknown>) {
  const puts: { body: unknown; ifMatch: string | null }[] = [];
  server.use(
    http.get('*/v1/meta', () =>
      HttpResponse.json({ version: '0.0.0', schema: {}, capabilities: { functions: true } }),
    ),
    http.get('*/v1/me', () => HttpResponse.json(fixture.fixtureMe)),
    http.get('*/v1/orgs/:org/users', () => HttpResponse.json({ items: [], next_cursor: null })),
    http.get('*/v1/orgs/:org/teams', () => HttpResponse.json({ items: [], next_cursor: null })),
    http.get('*/v1/projects/prj_1/publish-policy', () =>
      HttpResponse.json(policy, { headers: { ETag: '"1"' } }),
    ),
    http.put('*/v1/projects/prj_1/publish-policy', async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      puts.push({ body, ifMatch: request.headers.get('If-Match') });
      return HttpResponse.json({ ...policy, ...body, revision: 2 }, { headers: { ETag: '"2"' } });
    }),
  );
  sessionStore.setCookieSession();
  const rootRoute = createRootRoute({
    component: () => <PublishPolicySettings project="prj_1" canManage />,
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return puts;
}

const base = {
  agent_publish: 'non_widening',
  changed_at_ms: null,
  changed_by: null,
  revision: 1,
};

test('turns on the independent reviewer and keeps the publishing mode', async () => {
  const puts = renderPolicy({ ...base, independent_review: false });
  const user = userEvent.setup();
  const toggle = await screen.findByRole('checkbox', { name: 'Require an independent reviewer' });
  expect(toggle).not.toBeChecked();
  const save = screen.getByRole('button', { name: 'Save publication policy' });
  expect(save).toBeDisabled();
  await user.click(toggle);
  await user.click(save);
  await waitFor(() =>
    expect(puts).toEqual([
      { body: { agent_publish: 'non_widening', independent_review: true }, ifMatch: '"1"' },
    ]),
  );
  expect(await screen.findByText('Publication policy saved.')).toBeVisible();
});

test('hides the independent reviewer from servers that do not report it', async () => {
  const puts = renderPolicy(base);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('radio', { name: 'Require approval for every change' }));
  expect(screen.queryByRole('checkbox', { name: 'Require an independent reviewer' })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Save publication policy' }));
  await waitFor(() =>
    expect(puts).toEqual([{ body: { agent_publish: 'propose' }, ifMatch: '"1"' }]),
  );
});
