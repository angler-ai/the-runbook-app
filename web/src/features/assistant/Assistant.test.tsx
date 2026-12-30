import { settingsKey } from './api';
import { AccountHistory } from './AccountHistory';
import { AssistantHost, HomeQuestion, useAssistantSkill } from './AssistantHost';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { http, HttpResponse } from 'msw';
import { registerStepUpHandler } from '../../api/step-up';
import { sessionStore } from '../../api/token-store';
import { server } from '../../test/msw/server';
import { fixtureStatus } from '../../../e2e/runner/fixtures';
import { Assistant } from './Assistant';
import { AssistantSettingsTab } from './AssistantSettingsTab';

const base = '*/v1/orgs/o/assistant';
const settings = {
  enabled: true,
  runner_id: 'install_sample',
  runner_group_id: 'group_sample',
  profile_id: 'm',
  org_day_usd: 20,
  org_month_usd: 200,
  user_day_usd: 5,
  instructions: '',
  summaries: { enabled: false, profile_id: '' },
};
const empty = { id: 'c', title: 'First chat', messages: [] };
const action = {
  id: 'a',
  title: 'Start release',
  summary: 'Run the published version.',
  fields: [{ label: 'Region', value: 'West' }],
  status: 'pending',
  href: '/p/ops',
};
const pending = {
  ...empty,
  messages: [{ id: 'reply', role: 'assistant', blocks: [{ type: 'action', action }] }],
};
const context = { path: '/p/ops/runbooks/r', project_id: 'ops', runbook_id: 'r' };
const panel = <Assistant org="o" context={context} />;
const stream = (events: string) =>
  new HttpResponse(events, { headers: { 'Content-Type': 'text/event-stream' } });
const end = 'event: end\ndata: {"reason":"complete"}\n\n';
function mount(element = panel) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
  return userEvent.setup();
}
beforeEach(() => {
  sessionStore.setCookieSession();
  server.use(
    http.get(base, () => HttpResponse.json(settings, { headers: { ETag: '"one"' } })),
    http.get(base + '/conversations', () => HttpResponse.json({ items: [empty] })),
    http.get(base + '/conversations/c', () => HttpResponse.json(pending)),
    http.post(base + '/conversations', () => HttpResponse.json(empty)),
    http.get(base + '/usage', () => HttpResponse.json({ cost_usd: 3.45 })),
    http.get('*/v1/orgs/o/runner', () =>
      HttpResponse.json({
        ...fixtureStatus,
        groups: [{ ...fixtureStatus.groups[0], all_projects: true }],
      }),
    ),
    http.get('*/v1/runners/:ri/proxy/runner/v1/providers', () =>
      HttpResponse.json({
        items: [{ id: 'model', type: 'anthropic', sharing: { projects: 'all' } }],
      }),
    ),
    http.get('*/v1/runners/:ri/proxy/runner/v1/profiles', () =>
      HttpResponse.json({
        items: [
          {
            id: 'm',
            provider_id: 'model',
            name: 'Standard',
            model: 'small',
            sharing: { projects: 'all' },
          },
        ],
      }),
    ),
  );
});
afterEach(() => {
  sessionStore.clearCookieSession();
  sessionStorage.clear();
});
it('stays hidden when disabled, including the shortcut', async () => {
  const read = vi.fn();
  server.use(
    http.get(base, () => {
      read();
      return HttpResponse.json({ enabled: false });
    }),
  );
  mount(
    <AssistantHost>
      {panel}
      <HomeQuestion />
    </AssistantHost>,
  );
  expect(screen.queryByRole('textbox', { name: 'Ask the assistant' })).toBeNull();
  await waitFor(() => expect(read).toHaveBeenCalled());
  fireEvent.keyDown(window, { ctrlKey: true, key: 'j' });
  expect(screen.queryByRole('button', { name: 'Assistant' })).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
});
it('sends the page, reloads after disconnect without replay, confirms once and restores focus', async () => {
  const posted = vi.fn(),
    confirmed = vi.fn();
  server.use(
    http.post(base + '/conversations/c/messages', async ({ request }) => {
      posted(await request.json(), request.headers.get('x-runbook-csrf'));
      return stream('event: text\ndata: {"delta":"Working"}\n\n');
    }),
    http.post(base + '/conversations/c/actions/a', async ({ request }) => {
      confirmed(await request.json());
      return stream(end);
    }),
    http.get(base + '/conversations/c', () =>
      HttpResponse.json(
        confirmed.mock.calls.length
          ? {
              ...empty,
              messages: [
                {
                  id: 'reply',
                  role: 'assistant',
                  blocks: [{ type: 'action', action: { ...action, status: 'succeeded' } }],
                },
              ],
            }
          : pending,
      ),
    ),
  );
  const cache = new QueryClient();
  const keys = [
    ['orgs', 'o', 'users'],
    ['orgs', 'o', 'teams', 't', 'members'],
    ['directory', 'teams', 'o'],
    ['slack-apps', 'o'],
    ['projects', 'p', 'members'],
    ['tokens', 'service'],
  ];
  keys.forEach((key) => cache.setQueryData(key, []));
  render(<QueryClientProvider client={cache}>{panel}</QueryClientProvider>);
  const user = userEvent.setup();
  const trigger = await screen.findByRole('button', { name: 'Assistant' });
  fireEvent.keyDown(window, { metaKey: true, key: 'j' });
  const input = await screen.findByRole('textbox', { name: 'Message' });
  expect(input).toHaveFocus();
  await user.click(screen.getByText('Walk me through this runbook.'));
  await user.keyboard('{Enter}');
  expect(await screen.findByText('West')).toBeVisible();
  expect(posted).toHaveBeenCalledExactlyOnceWith(
    {
      text: 'Walk me through this runbook.',
      context: { ...context, subject: { kind: 'runbook', id: 'r', project_id: 'ops' } },
    },
    '1',
  );
  const confirm = screen.getByRole('button', { name: 'Confirm' });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(await screen.findByText('Change applied')).toBeVisible();
  expect(confirmed).toHaveBeenCalledExactlyOnceWith({ decision: 'confirm' });
  await waitFor(() =>
    expect(keys.every((key) => cache.getQueryState(key)?.isInvalidated)).toBe(true),
  );
  await user.keyboard('{Escape}');
  await waitFor(() => expect(trigger).toHaveFocus());
});
it('loads history, dismisses a proposal and deletes only after confirmation', async () => {
  const removed = vi.fn(),
    dismiss = vi.fn();
  server.use(
    http.delete(base + '/conversations/c', () => {
      removed();
      return new HttpResponse(null, { status: 204 });
    }),
    http.post(base + '/conversations/c/actions/a', async ({ request }) => {
      dismiss(await request.json());
      return stream(end);
    }),
  );
  const user = mount();
  await user.click(await screen.findByRole('button', { name: 'Assistant' }));
  await user.click(screen.getByLabelText('Conversation history'));
  await user.click(await screen.findByText('First chat'));
  await user.click(await screen.findByRole('button', { name: 'Dismiss' }));
  await waitFor(() => expect(dismiss).toHaveBeenCalledExactlyOnceWith({ decision: 'dismiss' }));
  await waitFor(() => expect(screen.getByLabelText('Conversation history')).toBeEnabled());
  await user.click(screen.getByLabelText('Conversation history'));
  await user.click(await screen.findByLabelText('Delete First chat'));
  expect(removed).not.toHaveBeenCalled();
  await user.click(within(screen.getByRole('alertdialog')).getByText('Delete'));
  await waitFor(() => expect(removed).toHaveBeenCalledOnce());
});
it('preserves edits and the original ETag on conflict until explicit reload', async () => {
  const put = vi.fn();
  server.use(
    http.put(base, async ({ request }) => {
      put(await request.json(), request.headers.get('if-match'));
      return HttpResponse.json({ status: 412 }, { status: 412 });
    }),
  );
  const user = mount(<AssistantSettingsTab org="o" />);
  expect(await screen.findByText(/\$3.45/)).toBeVisible();
  await user.type(await screen.findByLabelText('Instructions'), 'Use UTC');
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/changed/i);
  expect(put).toHaveBeenCalledExactlyOnceWith({ ...settings, instructions: 'Use UTC' }, '"one"');
  expect(screen.getByLabelText('Instructions')).toHaveValue('Use UTC');
  await user.click(screen.getByText('Reload settings'));
  await waitFor(() => expect(screen.getByLabelText('Instructions')).toHaveValue(''));
});
it('shows live text before the POST completes, then stops and reconciles it', async () => {
  const stop = vi.fn();
  const encoder = new TextEncoder();
  let finish: () => void;
  server.use(
    http.post(
      base + '/conversations/c/messages',
      () =>
        new HttpResponse(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                encoder.encode('event: text\ndata: {"delta":"Reading **logs**"}\n\n'),
              );
              finish = () => {
                controller.enqueue(encoder.encode('event: end\ndata: {"reason":"stopped"}\n\n'));
                controller.close();
              };
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    ),
    http.post(base + '/conversations/c/stop', () => {
      stop();
      finish();
      return new HttpResponse(null, { status: 204 });
    }),
    http.get(base + '/conversations/c', () => HttpResponse.json(empty)),
  );
  const user = mount();
  await user.click(await screen.findByRole('button', { name: 'Assistant' }));
  await user.type(screen.getByLabelText('Message'), 'Check the log{Enter}');
  expect(await screen.findByText('logs')).toBeVisible();
  await user.click(screen.getByText('Stop'));
  expect(await screen.findByText('Reply stopped.')).toBeVisible();
  expect(stop).toHaveBeenCalledOnce();
});
it('replays the same settings and ETag after a successful MFA challenge', async () => {
  const attempts: unknown[] = [];
  const stepUp = vi.fn(async () => true);
  const unregister = registerStepUpHandler(stepUp);
  try {
    server.use(
      http.get('*/v1/me', () => HttpResponse.json({ user: { id: 'u' }, org: { id: 'o' } })),
      http.put(base, async ({ request }) => {
        attempts.push([await request.json(), request.headers.get('if-match')]);
        if (attempts.length === 1)
          return HttpResponse.json(
            { status: 403, code: 'auth.mfa_step_up', fresh_minutes: 10 },
            { status: 403, headers: { 'Content-Type': 'application/problem+json' } },
          );
        return HttpResponse.json(settings);
      }),
    );
    const user = mount(<AssistantSettingsTab org="o" />);
    await user.type(await screen.findByLabelText('Instructions'), 'Review changes');
    await user.click(screen.getByText('Save changes'));
    expect(await screen.findByText('Settings saved.')).toBeVisible();
    expect(stepUp).toHaveBeenCalledOnce();
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toEqual(attempts[1]);
  } finally {
    unregister();
  }
});
it('links to setup when the only available group is hosted', async () => {
  server.use(
    http.get('*/v1/orgs/o/runner', () =>
      HttpResponse.json({
        ...fixtureStatus,
        groups: [{ ...fixtureStatus.groups[0], kind: 'anthropic', all_projects: true }],
      }),
    ),
    http.get(base, () =>
      HttpResponse.json({ ...settings, enabled: false }, { headers: { ETag: '"one"' } }),
    ),
  );
  mount(<AssistantSettingsTab org="o" />);
  expect(await screen.findByText('Set up a runner')).toHaveAttribute('href', '/runner');
  for (const box of screen.getAllByRole('checkbox')) expect(box).toBeDisabled();
});

const catalog = {
  projects: [
    { id: 'ops', title: 'Operations' },
    { id: 'dev', title: 'Development' },
  ],
  scopes: ['executions:act', 'runbooks:read', 'runner:read', 'skills:read'],
  functions: true,
  runner: {
    ...fixtureStatus,
    status: 'online' as const,
    runners: [],
    groups: [
      {
        id: 'group_sample',
        kind: 'native' as const,
        name: 'Primary',
        projects: ['ops'],
        all_projects: false,
      },
    ],
  },
};
it('loads groups on demand, searches across projects and keeps a manual choice until reset', async () => {
  const list = vi.fn();
  const posted = vi.fn();
  server.use(
    http.get('*/v1/projects/:p/functions', ({ params }) => {
      list(params.p);
      return params.p === 'ops'
        ? new HttpResponse(null, { status: 403 })
        : HttpResponse.json({
            items: Array.from({ length: 80 }, (_, i) => ({ entry: { name: 'check_' + i } })),
          });
    }),
    http.post(base + '/conversations/c/messages', async ({ request }) => {
      posted(await request.json());
      return HttpResponse.json({ code: 'assistant.subject_not_found' }, { status: 404 });
    }),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (path: string, runbook_id: string) => (
    <QueryClientProvider client={client}>
      <Assistant org="o" catalog={catalog} context={{ path, runbook_id, project_id: 'ops' }} />
    </QueryClientProvider>
  );
  const { rerender } = render(view('/x/one', 'first'));
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Assistant' }));
  await user.click(screen.getByRole('button', { name: /Runbook.*first/ }));
  expect(list).not.toHaveBeenCalled();
  await user.click(await screen.findByRole('button', { name: 'Functions' }));
  expect(await screen.findByText(/Could not load.*Operations/)).toBeVisible();
  await user.type(screen.getByRole('searchbox'), 'check_79');
  await user.click(await screen.findByRole('button', { name: /check_79.*Development/ }));
  expect(screen.getByText('Explain this function.')).toBeVisible();
  rerender(view('/p/ops/runbooks/next/editor', 'next'));
  await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Why?{Enter}');
  expect(await screen.findByText(/Choose another item/)).toBeVisible();
  expect(posted).toHaveBeenCalledWith({
    text: 'Why?',
    context: {
      path: '/p/ops/runbooks/next/editor',
      runbook_id: 'next',
      project_id: 'ops',
      subject: { kind: 'function', id: 'check_79', project_id: 'dev' },
    },
  });
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveValue('Why?');
  await user.click(screen.getByRole('button', { name: /Use this page/ }));
  expect(screen.getByRole('button', { name: /Runbook.*next/ })).toBeVisible();
  rerender(view('/p/ops/runbooks/third', 'third'));
  expect(screen.getByRole('button', { name: /Runbook.*third/ })).toBeVisible();
});

it('opens a fresh general conversation from Home and shows stored subjects', async () => {
  const posted = vi.fn();
  server.use(
    http.post(base + '/conversations/c/messages', async ({ request }) => {
      posted(await request.json());
      return stream(end);
    }),
    http.get(base + '/conversations/c', () =>
      HttpResponse.json({
        ...empty,
        messages: [
          {
            id: 'q',
            role: 'user',
            subject: { kind: 'skill', id: 'v1', name: 'Incident triage' },
            blocks: [{ type: 'text', text: 'Review this.' }],
          },
        ],
      }),
    ),
  );
  const user = mount(
    <AssistantHost>
      <Assistant org="o" context={{ path: '/p/ops', project_id: 'ops' }} />
      <HomeQuestion />
    </AssistantHost>,
  );
  await user.type(
    await screen.findByRole('textbox', { name: 'Ask the assistant' }),
    'What needs attention?{Enter}',
  );
  expect(await screen.findByText(/Skill.*Incident triage/)).toBeVisible();
  expect(posted).toHaveBeenCalledWith({
    text: 'What needs attention?',
    context: { path: '/p/ops', project_id: 'ops' },
  });
  expect(screen.getByRole('textbox', { name: 'Message' })).toHaveFocus();
});

it('limits agents to allowed runner projects and sends the installation ID from outside a project', async () => {
  const read = vi.fn(),
    posted = vi.fn();
  server.use(
    http.get('*/v1/runners/:ri/proxy/runner/v1/projects/:p/agents', ({ params }) => {
      read(params.p);
      return HttpResponse.json({
        items: [{ id: 'a', name: 'Release reviewer', group_id: 'group_sample' }],
      });
    }),
    http.post(base + '/conversations/c/messages', async ({ request }) => {
      posted(await request.json());
      return stream(end);
    }),
  );
  const user = mount(
    <Assistant
      org="o"
      catalog={{ ...catalog, scopes: ['runner:read', 'executions:act'] }}
      context={{ path: '/tasks' }}
    />,
  );
  await user.click(await screen.findByRole('button', { name: 'Assistant' }));
  await user.click(screen.getByRole('button', { name: 'Choose an item' }));
  expect(screen.queryByRole('button', { name: 'Skills' })).toBeNull();
  await user.type(screen.getByRole('searchbox'), 'release');
  expect(await screen.findByText('Runbook Runner')).toBeVisible();
  expect(read).toHaveBeenCalledExactlyOnceWith('ops');
  await user.keyboard('{Enter}');
  expect(screen.getByText('What can this agent do?')).toBeVisible();
  await user.type(screen.getByRole('textbox', { name: 'Message' }), 'Explain{Enter}');
  await waitFor(() =>
    expect(posted).toHaveBeenCalledWith({
      text: 'Explain',
      context: {
        path: '/tasks',
        subject: { kind: 'agent', id: 'a', project_id: 'ops', runner_id: fixtureStatus.install_id },
      },
    }),
  );
});

it('keeps the execution ID, allows general questions and resets on new conversation', async () => {
  const posted = vi.fn();
  server.use(
    http.post(base + '/conversations/c/messages', async ({ request }) => {
      posted(await request.json());
      return stream(end);
    }),
  );
  const page = { path: '/x/e', runbook_id: 'r', project_id: 'ops', execution_id: 'e' };
  const user = mount(<Assistant org="o" context={page} runbookTitle="Deploy" />);
  await user.click(await screen.findByRole('button', { name: 'Assistant' }));
  const ask = async () =>
    user.type(screen.getByRole('textbox', { name: 'Message' }), 'Help{Enter}');
  await ask();
  expect(await screen.findByText('West')).toBeVisible();
  expect(posted).toHaveBeenLastCalledWith({
    text: 'Help',
    context: { ...page, subject: { kind: 'runbook', id: 'r', project_id: 'ops' } },
  });
  await user.click(screen.getByRole('button', { name: /Runbook.*Deploy/ }));
  await user.click(screen.getByRole('button', { name: /No selection/ }));
  await ask();
  await waitFor(() => expect(posted).toHaveBeenLastCalledWith({ text: 'Help', context: page }));
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'New conversation' })).toBeEnabled(),
  );
  await user.click(screen.getByRole('button', { name: 'New conversation' }));
  expect(screen.getByRole('button', { name: /Runbook.*Deploy/ })).toBeVisible();
});

const recommended = {
  id: 'fast',
  provider_id: 'model',
  name: 'Fast',
  model: 'anthropic/claude-opus-5-6-20261130',
  options: { effort: 'low' },
  sharing: { projects: 'all' },
};
function profilesForSettings(profile_id: string, items: unknown[]) {
  const put = vi.fn();
  server.use(
    http.get(base, () =>
      HttpResponse.json(
        { ...settings, profile_id, enabled: put.mock.calls.length > 0 },
        { headers: { ETag: '"one"' } },
      ),
    ),
    http.get('*/v1/runners/:ri/proxy/runner/v1/profiles', () => HttpResponse.json({ items })),
    http.put(base, async ({ request }) => {
      put(await request.json());
      return HttpResponse.json(settings);
    }),
  );
  return put;
}
it.each(['', 'custom'])(
  'recommends low effort without overwriting the saved profile "%s" or saving anything',
  async (saved) => {
    const put = profilesForSettings(saved, [
      { ...recommended, id: 'restricted', sharing: { projects: 'none' } },
      { ...recommended, id: 'custom', options: { effort: 'high' } },
      recommended,
    ]);
    const user = mount(<AssistantSettingsTab org="o" />);
    expect(await screen.findByRole('option', { name: /low.*Recommended/ })).toHaveValue('fast');
    expect(screen.getByRole('combobox', { name: 'Model profile' })).toHaveValue(saved || 'fast');
    expect(screen.queryByText(/profiles starts a new conversation/i)).toBeNull();
    expect(screen.getByRole('checkbox', { name: /Enable for everyone/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(put).not.toHaveBeenCalled();
    expect(screen.queryByText(/spent this month|Loading monthly use/)).toBeNull();
    await user.click(screen.getByRole('checkbox', { name: /Enable for everyone/ }));
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        expect.objectContaining({ profile_id: saved || 'fast', enabled: true }),
      ),
    );
    expect(await screen.findByText(/spent this month/)).toBeVisible();
  },
);
it('offers a prefilled profile when the recommended effort is unavailable', async () => {
  profilesForSettings('', [{ ...recommended, options: { effort: 'medium' } }]);
  mount(<AssistantSettingsTab org="o" />);
  expect(await screen.findByRole('link', { name: 'Create recommended profile' })).toHaveAttribute(
    'href',
    '/runner/group_sample/models#assistant-profile',
  );
  expect(screen.getByRole('combobox', { name: 'Model profile' })).toHaveValue('');
});

const haiku = { ...recommended, id: 'small', name: 'Summaries', model: 'claude-haiku-5-5' };
const summarize = { name: /Show a Summarize button/ };
it('turns summaries on while the assistant stays off, with the suggested profile', async () => {
  const put = vi.fn();
  profilesForSettings('', [{ ...recommended, id: 'other', model: 'large' }, haiku]);
  server.use(
    http.put(base, async ({ request }) => {
      put(await request.json(), request.headers.get('if-match'));
      return HttpResponse.json(settings);
    }),
  );
  const user = mount(<AssistantSettingsTab org="o" />);
  const picker = await screen.findByRole('combobox', { name: 'Summary model profile' });
  await waitFor(() => expect(picker).toHaveValue('small'));
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await user.click(screen.getByRole('checkbox', summarize));
  await user.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(await screen.findByText('Settings saved.')).toBeVisible();
  expect(put).toHaveBeenCalledExactlyOnceWith(
    {
      ...settings,
      enabled: false,
      profile_id: '',
      summaries: { enabled: true, profile_id: 'small' },
    },
    expect.any(String),
  );
});
it('needs a summary profile before saving and links to a prefilled one', async () => {
  profilesForSettings('', [{ ...haiku, options: { effort: 'high' } }]);
  const user = mount(<AssistantSettingsTab org="o" />);
  expect(await screen.findByRole('link', { name: 'Create summary profile' })).toHaveAttribute(
    'href',
    '/runner/group_sample/models#summaries-profile',
  );
  await user.click(screen.getByRole('checkbox', summarize));
  const save = screen.getByRole('button', { name: 'Save changes' });
  expect(save).toBeDisabled();
  await user.selectOptions(screen.getByLabelText('Summary model profile'), 'small');
  expect(save).toBeEnabled();
});

it('skips an otherwise recommended provider whose model credential is restricted to a different group', async () => {
  profilesForSettings('', [
    recommended,
    { ...recommended, id: 'other', model: 'claude-opus-5-6@20261130', provider_id: 'other' },
  ]);
  server.use(
    http.get('*/v1/runners/:ri/proxy/runner/v1/providers', () =>
      HttpResponse.json({
        items: [
          {
            id: 'model',
            type: 'anthropic',
            sharing: { projects: 'all' },
            credential_id: 'restricted',
          },
          { id: 'other', type: 'vertex', auth: 'attached', sharing: { projects: 'all' } },
        ],
      }),
    ),
    http.get('*/v1/runners/:ri/proxy/runner/v1/credentials', () =>
      HttpResponse.json({
        items: [
          {
            id: 'restricted',
            type: 'model-provider',
            status: 'active',
            groups: ['different'],
            sharing: { projects: 'all' },
            delivery: ['model'],
          },
        ],
      }),
    ),
  );
  mount(<AssistantSettingsTab org="o" />);
  expect(await screen.findByRole('option', { name: /Recommended/ })).toHaveValue('other');
});

it('follows the function editor, skill detail selection and agent settings across navigation', async () => {
  function ActiveSkill({ name }: { name: string }) {
    useAssistantSkill('ops', 'hash-' + name, name);
    return null;
  }
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function view(path: string, skill?: string) {
    return (
      <QueryClientProvider client={client}>
        <AssistantHost>
          <Assistant
            org="o"
            context={{ path, project_id: 'ops' }}
            catalog={catalog}
            functionName={path.includes('/functions/') ? 'verify' : undefined}
            agent={path.includes('/agents/') ? { id: 'abc', name: 'Auditor' } : undefined}
          />
          {skill && <ActiveSkill name={skill} />}
        </AssistantHost>
      </QueryClientProvider>
    );
  }
  const { rerender } = render(view('/p/ops/functions/verify'));
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Assistant' }));
  expect(screen.getByRole('button', { name: /Function.*verify/ })).toBeVisible();
  rerender(view('/p/ops/skills', 'Release'));
  expect(screen.getByRole('button', { name: /Skill.*Release/ })).toBeVisible();
  rerender(view('/p/ops/skills', 'Rollback'));
  expect(screen.getByRole('button', { name: /Skill.*Rollback/ })).toBeVisible();
  rerender(view('/runner/group_sample/agents/ops/abc'));
  expect(screen.getByRole('button', { name: /Agent.*Auditor/ })).toBeVisible();
});

it.each([true, false])(
  'opens history while disabled and respects delete access (%s)',
  async (canDelete) => {
    const remove = vi.fn();
    server.use(
      http.get(base, () => HttpResponse.json({ enabled: false })),
      http.delete(base + '/conversations/c', () => {
        remove();
        return new HttpResponse(null, { status: 204 });
      }),
    );
    const user = mount(
      <>
        <Assistant org="o" context={context} />
        <AccountHistory org="o" canDelete={canDelete} />
      </>,
    );
    await user.click(await screen.findByRole('button', { name: 'View conversations' }));
    await user.click(await screen.findByText('First chat'));
    expect(await screen.findByText('West')).toBeVisible();
    expect(screen.queryByRole('textbox', { name: 'Message' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Conversation history' }));
    await screen.findByText('First chat');
    if (canDelete) {
      await user.click(screen.getByLabelText('Delete First chat'));
      await user.click(within(screen.getByRole('alertdialog')).getByText('Delete'));
      await waitFor(() => expect(remove).toHaveBeenCalledOnce());
    } else expect(screen.queryByLabelText('Delete First chat')).toBeNull();
  },
);
it('allows a signed-in viewer to ask questions without executions:act', async () => {
  const user = mount(
    <AssistantHost>
      <Assistant org="o" context={context} catalog={{ ...catalog, scopes: ['executions:read'] }} />
      <HomeQuestion />
      <AccountHistory org="o" canDelete={false} />
    </AssistantHost>,
  );
  expect(await screen.findByRole('button', { name: 'Assistant' })).toBeVisible();
  expect(await screen.findByLabelText('Ask the assistant')).toBeVisible();
  await user.click(await screen.findByRole('button', { name: 'View conversations' }));
  expect(await screen.findByText('First chat')).toBeVisible();
});
it('pages a long conversation from its newest messages, retaining access to earlier questions', async () => {
  server.use(
    http.get(base + '/conversations/c', () =>
      HttpResponse.json({
        ...empty,
        context_fraction: 0.81,
        messages: Array.from({ length: 1000 }, (_, i) => ({
          id: String(i),
          role: 'user',
          blocks: [{ type: 'text', text: 'Question ' + i }],
        })),
      }),
    ),
  );
  const user = mount();
  await user.click(await screen.findByRole('button', { name: 'Assistant' }));
  await user.click(screen.getByLabelText('Conversation history'));
  await user.click(await screen.findByText('First chat'));
  expect(await screen.findByText('Question 999')).toBeVisible();
  expect(screen.getAllByRole('article').length).toBeLessThan(100);
  expect(screen.getByText(/getting long/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: /Show earlier messages/ }));
  expect(screen.getByText('Question 949')).toBeVisible();
  expect(screen.getByText('Question 999')).toBeVisible();
});
it('announces each turn and card once, without announcing growing text', async () => {
  server.use(
    http.post(base + '/conversations/c/messages', () =>
      stream(
        'event: text\ndata: {"delta":"First"}\n\nevent: text\ndata: {"delta":" part"}\n\n' +
          'event: action\ndata: ' +
          JSON.stringify(action) +
          '\n\nevent: action\ndata: ' +
          JSON.stringify({ ...action, status: 'running' }) +
          '\n\n' +
          end,
      ),
    ),
  );
  const user = mount();
  await user.click(await screen.findByRole('button', { name: 'Assistant' }));
  await user.type(screen.getByLabelText('Message'), 'Explain{Enter}');
  await waitFor(() => expect(screen.getByLabelText('Conversation history')).toBeEnabled());
  const log = screen.getByRole('log', { name: 'Assistant updates' });
  expect(log).toHaveTextContent('Reply started.');
  expect(log).toHaveTextContent('Reply finished.');
  expect(log.textContent?.match(/Start release/g)).toHaveLength(1);
  expect(log.textContent?.match(/First/g)).toHaveLength(1);
  expect(screen.getByLabelText('Conversation')).not.toHaveAttribute('aria-live');
});

it('refreshes a conversation changed in another tab without losing the current draft or replaying writes', async () => {
  let saved = pending;
  const post = vi.fn();
  server.use(
    http.get(base + '/conversations/c', () => HttpResponse.json(saved)),
    http.post(base + '/conversations/c/actions/a', () => {
      post();
      saved = {
        ...pending,
        messages: [
          {
            id: 'reply',
            role: 'assistant',
            blocks: [{ type: 'action', action: { ...action, status: 'succeeded' } }],
          },
        ],
      };
      return stream(end);
    }),
  );
  const open = async () => {
    const count = screen.queryAllByRole('button', { name: 'Assistant' }).length;
    const user = mount();
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'Assistant' })).toHaveLength(count + 1),
    );
    await user.click(screen.getAllByRole('button', { name: 'Assistant' }).at(-1)!);
    const dialog = within(screen.getAllByRole('dialog').at(-1)!);
    await user.click(dialog.getByLabelText('Conversation history'));
    await user.click(await dialog.findByText('First chat'));
    await dialog.findByText('West');
    return dialog;
  };
  const first = await open();
  const draft = first.getByLabelText('Message');
  fireEvent.change(draft, { target: { value: 'My next question' } });
  const second = await open();
  fireEvent.click(second.getByRole('button', { name: 'Confirm' }));
  await waitFor(() => expect(first.getByText('Change applied')).toBeVisible());
  expect(second.getByText('Change applied')).toBeVisible();
  expect(draft).toHaveValue('My next question');
  expect(post).toHaveBeenCalledOnce();
});
it('reads termination from history on a fresh device and ignores stale browser data', async () => {
  sessionStorage.setItem('runbook.assistant.replies.c', JSON.stringify([['legacy', 'stopped']]));
  const messages = ['legacy', 'stopped', 'failed', 'output_limit'].map((id) => ({
    id,
    role: 'assistant',
    termination: id === 'legacy' ? undefined : id,
    blocks: [{ type: 'text', text: 'Reply ' + id }],
    cost_usd: 0.01,
  }));
  server.use(http.get(base + '/conversations/c', () => HttpResponse.json({ ...empty, messages })));
  const user = mount(<AccountHistory org="o" canDelete={false} />);
  await user.click(screen.getByRole('button', { name: 'View conversations' }));
  await user.click(await screen.findByText('First chat'));
  await screen.findByText('Reply legacy');
  const entries = screen.getAllByRole('article');
  expect(entries[0]).not.toHaveTextContent('Reply stopped.');
  expect(entries[1]).toHaveTextContent('Reply stopped.');
  expect(entries[2]).toHaveTextContent(/could not finish/i);
  expect(entries[3]).toHaveTextContent(/output limit.*smaller change/i);
});
it.each([
  [
    'event: error\ndata: {"code":"assistant.length","message":"Incomplete"}\n\n',
    'output_limit',
    /output limit.*smaller change/i,
  ],
  ['event: end\ndata: {"reason":"error"}\n\n', 'failed', /could not finish/i],
  ['event: end\ndata: {"reason":"stopped"}\n\n', 'stopped', /Reply stopped/i],
] as const)(
  'shows %s once and reloads the status without browser storage',
  async (events, termination, status) => {
    const saved = {
      ...empty,
      messages: [
        {
          id: 'partial',
          role: 'assistant',
          termination,
          blocks: [{ type: 'text', text: 'Only **part** of the answer.' }],
        },
      ],
    };
    server.use(
      http.post(base + '/conversations/c/messages', () =>
        stream('event: text\ndata: {"delta":"Only **part** of the answer."}\n\n' + events),
      ),
      http.get(base + '/conversations/c', () => HttpResponse.json(saved)),
    );
    const user = mount();
    await user.click(await screen.findByRole('button', { name: 'Assistant' }));
    await user.type(screen.getByLabelText('Message'), 'Explain the release{Enter}');
    await waitFor(() => expect(screen.getByLabelText('Conversation history')).toBeEnabled());
    await screen.findByText('part');
    expect(screen.getByRole('status')).toHaveTextContent(status);
    expect(screen.getAllByText(status)).toHaveLength(1);
    expect(sessionStorage.getItem('runbook.assistant.replies.c')).toBeNull();
    await user.click(screen.getByLabelText('Conversation history'));
    await user.click(await screen.findByText('First chat'));
    expect(await screen.findByText('part')).toBeVisible();
    expect(screen.getByText(status)).toBeVisible();
  },
);
it.each([
  ['assistant.request_invalid', /send your message again/i],
  ['assistant.model_unavailable', /model is busy or unavailable.*try again shortly/i],
] as const)('explains %s for both stream and HTTP errors without retrying', async (code, hint) => {
  const post = vi.fn();
  const problem = { code, message: 'Raw runner error', detail: 'Raw runner error' };
  server.use(
    http.post(base + '/conversations/c/messages', () => {
      post();
      return post.mock.calls.length === 1
        ? stream('event: error\ndata: ' + JSON.stringify(problem) + '\n\n')
        : HttpResponse.json(problem, { status: 422 });
    }),
    http.get(base + '/conversations/c', () => HttpResponse.json(empty)),
  );
  const user = mount();
  await user.click(await screen.findByRole('button', { name: 'Assistant' }));
  for (const attempt of [1, 2]) {
    await user.type(screen.getByLabelText('Message'), 'Explain{Enter}');
    await waitFor(() => expect(post).toHaveBeenCalledTimes(attempt));
    await waitFor(() => expect(screen.getByLabelText('Conversation history')).toBeEnabled());
    expect(screen.getByRole('status')).toHaveTextContent(hint);
    expect(screen.queryByText('Raw runner error')).toBeNull();
  }
});

it('keeps the conversation and draft through a settings refresh and an admission conflict', async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const send = vi.fn();
  const create = vi.fn();
  let profile = 'm';
  server.use(
    http.get(base, () => HttpResponse.json({ ...settings, profile_id: profile })),
    http.post(base + '/conversations', () => {
      create();
      return HttpResponse.json(empty);
    }),
    http.post(base + '/conversations/c/messages', async ({ request }) => {
      send(await request.json());
      return send.mock.calls.length === 1
        ? HttpResponse.json({ code: 'assistant.profile_changed' }, { status: 409 })
        : stream(end);
    }),
  );
  render(<QueryClientProvider client={cache}>{panel}</QueryClientProvider>);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Assistant' }));
  await user.click(screen.getByLabelText('Conversation history'));
  await user.click(await screen.findByText('First chat'));
  await screen.findByText('West');
  const input = screen.getByLabelText('Message');
  await user.type(input, 'Continue here');
  profile = 'next';
  await cache.invalidateQueries({ queryKey: settingsKey('o') });
  await user.keyboard('{Enter}');
  expect(await screen.findByText('Settings just changed. Send your message again.')).toBeVisible();
  expect(screen.getByLabelText('Message')).toHaveValue('Continue here');
  expect(screen.getByText('West')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Reload conversation' }));
  await screen.findByText('West');
  expect(screen.getByLabelText('Message')).toHaveValue('Continue here');
  await user.click(screen.getByLabelText('Message'));
  await user.keyboard('{Enter}');
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  expect(create).not.toHaveBeenCalled();
  await waitFor(() => expect(input).toHaveValue(''));
});

it('labels costs only for multiple known models, while streaming and after loading history', async () => {
  const first = {
    id: 'first',
    role: 'assistant',
    model: 'model-one',
    cost_usd: 0.04,
    blocks: [{ type: 'text', text: 'First answer' }],
  };
  const legacy = { ...first, id: 'legacy', model: undefined, cost_usd: 0.02 };
  const next = { ...first, id: 'next', model: 'model-two', cost_usd: 0.08 };
  let finish: () => void;
  let done = false;
  server.use(
    http.get(base + '/conversations/c', () =>
      HttpResponse.json({ ...empty, messages: done ? [legacy, first, next] : [legacy, first] }),
    ),
    http.post(
      base + '/conversations/c/messages',
      () =>
        new HttpResponse(
          new ReadableStream({
            start(controller) {
              const encoder = new TextEncoder();
              controller.enqueue(
                encoder.encode('event: cost\ndata: {"turn_usd":0.08,"model":"model-two"}\n\n'),
              );
              finish = () => {
                done = true;
                controller.enqueue(encoder.encode(end));
                controller.close();
              };
            },
          }),
          { headers: { 'Content-Type': 'text/event-stream' } },
        ),
    ),
  );
  const user = mount();
  await user.click(await screen.findByRole('button', { name: 'Assistant' }));
  await user.click(screen.getByLabelText('Conversation history'));
  await user.click(await screen.findByText('First chat'));
  await screen.findByText('$0.04');
  expect(screen.queryByText(/model-one/)).toBeNull();
  await user.type(screen.getByLabelText('Message'), 'Continue{Enter}');
  try {
    expect(await screen.findByText(/\$0\.08.*model-two/)).toBeVisible();
    expect(screen.getByText(/\$0\.04.*model-one/)).toBeVisible();
  } finally {
    finish!();
  }
  await waitFor(() => expect(screen.getByLabelText('Conversation history')).toBeEnabled());
  expect(screen.getByText(/\$0\.08.*model-two/)).toBeVisible();
  expect(screen.getByText(/\$0\.04.*model-one/)).toBeVisible();
  expect(screen.getByText('$0.02')).toBeVisible();
});
