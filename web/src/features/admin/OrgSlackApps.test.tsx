import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, it, expect } from 'vitest';
import { tokenStore } from '../../api/token-store';
import { server } from '../../test/msw/server';
import { OrgSlackApps } from './OrgSlackApps';
const base = '*/v1/orgs/org_1/slack-apps';
const app = {
  id: 'sla_1',
  slug: 'help',
  name: 'Help',
  api_app_id: 'A1',
  team_id: 'T1',
  bot_user_id: 'U1',
  projects: null,
  follow_ups: false,
  redact_contacts: true,
  disabled: false,
  last_event_at_ms: 1234,
};
function open() {
  tokenStore.set('trb_pat_test');
  render(
    <QueryClientProvider client={new QueryClient()}>
      <OrgSlackApps org="org_1" projects={[{ id: 'p1', title: 'API' }]} />
    </QueryClientProvider>,
  );
  return userEvent.setup();
}
afterEach(() => tokenStore.clear());
it('shows the manifest and the follow-up privacy notice before credentials', async () => {
  let created: unknown;
  server.use(
    http.get(base, () => HttpResponse.json({ items: [] })),
    http.post(base + '/manifest', () =>
      HttpResponse.json({ id: 'sla_1', manifest: { features: { agent_view: {} } } }),
    ),
    http.post(base, async ({ request }) => {
      created = await request.json();
      return HttpResponse.json(app, { status: 201 });
    }),
  );
  const user = open();
  await user.click(await screen.findByRole('button', { name: 'Add app' }));
  await user.type(screen.getByLabelText('Name'), 'Help');
  await user.type(screen.getByLabelText('App slug'), 'help');
  await user.click(screen.getByLabelText('Allow follow-ups'));
  expect(screen.getByText(/every message/i)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Show manifest' }));
  expect((await screen.findByLabelText<HTMLTextAreaElement>('Slack manifest')).value).toContain(
    'agent_view',
  );
  await user.type(screen.getByLabelText('Slack app ID'), 'A1');
  await user.type(screen.getByLabelText('Bot token'), 'xoxb-test');
  await user.type(screen.getByLabelText('Signing secret'), 'private');
  await user.click(screen.getByRole('button', { name: 'Save app' }));
  await waitFor(() =>
    expect(created).toMatchObject({
      id: 'sla_1',
      follow_ups: true,
      bot_token: 'xoxb-test',
      signing_secret: 'private',
    }),
  );
});
it('tests, edits without re-sending secrets and confirms deletion with visible errors', async () => {
  let edited: unknown;
  server.use(
    http.get(base, () => HttpResponse.json({ items: [app] })),
    http.post(base + '/sla_1/test', () =>
      HttpResponse.json({ missing_scopes: [], events_received: true }),
    ),
    http.put(base + '/sla_1', async ({ request }) => {
      edited = await request.json();
      return HttpResponse.json(app);
    }),
    http.delete(base + '/sla_1', () =>
      HttpResponse.json({ code: 'slack_app.in_use', runbooks: ['helper'] }, { status: 409 }),
    ),
  );
  const user = open();
  await user.click(await screen.findByRole('button', { name: 'Test connection' }));
  expect(await screen.findByText(/events received/i)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  expect(screen.getByLabelText('Bot token')).toHaveValue('');
  await user.click(screen.getByRole('button', { name: 'Save app' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(edited).toMatchObject({ slug: 'help' });
  expect(edited).not.toHaveProperty('bot_token');
  expect(edited).not.toHaveProperty('signing_secret');
  await user.click(screen.getByRole('button', { name: 'Delete' }));
  const dialog = within(screen.getByRole('dialog'));
  await user.click(dialog.getByRole('button', { name: 'Delete app' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent('helper');
});

it('lists only the settings to add to an existing app', async () => {
  server.use(
    http.get(base, () => HttpResponse.json({ items: [] })),
    http.post(base + '/manifest', () => HttpResponse.json({ id: 'sla_1', manifest: {} })),
    http.post(base, async ({ request }) => {
      expect(await request.json()).not.toHaveProperty('bot_token');
      return HttpResponse.json(
        { ...app, disabled: true, bot_user_id: '', team_id: '' },
        { status: 201 },
      );
    }),
    http.get(base + '/sla_1/manifest', () =>
      HttpResponse.json({
        features: { agent_view: { agent_description: 'Ask here' } },
        oauth_config: { scopes: { bot: ['im:history', 'chat:write'] } },
        settings: {
          event_subscriptions: {
            bot_events: ['app_mention', 'message.im'],
            request_url: 'https://host/apps/1/events',
          },
          interactivity: { request_url: 'https://host/apps/1/interactions' },
        },
      }),
    ),
  );
  const user = open();
  await user.click(await screen.findByRole('button', { name: 'Add app' }));
  await user.click(screen.getByLabelText('I already have a Slack app'));
  await user.type(screen.getByLabelText('Name'), 'Help');
  await user.type(screen.getByLabelText('App slug'), 'help');
  await user.click(screen.getByRole('button', { name: 'Show settings' }));
  await user.type(await screen.findByLabelText('Slack app ID'), 'A1');
  await user.type(screen.getByLabelText('Signing secret'), 'secret');
  expect(screen.queryByText('https://host/apps/1/events')).toBeNull();
  expect(screen.queryByText('Copy manifest')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Save app' }));
  expect(await screen.findByText('https://host/apps/1/events')).toBeVisible();
  expect(screen.getByText(/setup not finished/i)).toBeVisible();
  for (const value of [
    'https://host/apps/1/interactions',
    'im:history, chat:write',
    'app_mention, message.im',
    'Ask here',
  ])
    expect(screen.getByText(value)).toBeVisible();
  expect(screen.getByText('Full manifest').closest('details')).not.toHaveAttribute('open');
});

it('keeps an unfinished app out of service until a token is saved', async () => {
  let updated: unknown;
  server.use(
    http.get(base, () =>
      HttpResponse.json({ items: [{ ...app, team_id: '', bot_user_id: '', disabled: true }] }),
    ),
    http.put(base + '/sla_1', async ({ request }) => {
      updated = await request.json();
      return HttpResponse.json(app);
    }),
  );
  const user = open();
  expect(await screen.findByText(/setup not finished/i)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Test connection' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: 'Edit' }));
  await user.type(screen.getByLabelText('Bot token'), 'xoxb-bot');
  await user.click(screen.getByRole('button', { name: 'Save app' }));
  await waitFor(() => expect(updated).toMatchObject({ bot_token: 'xoxb-bot', disabled: false }));
  expect(updated).not.toHaveProperty('signing_secret');
});

it('explains how to start when there are no Slack apps', async () => {
  server.use(http.get(base, () => HttpResponse.json({ items: [] })));
  open();
  expect(await screen.findByRole('link', { name: /set up a Slack agent/i })).toHaveAttribute(
    'href',
    'https://docs.therunbook.app/agents/slack/',
  );
  expect(screen.getByText(/choose Add app/i)).toBeVisible();
  expect(screen.queryByRole('table')).toBeNull();
});
