import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sessionStore } from '../../api/token-store';
import { expectNoAxeViolations } from '../../test/axe';
import { server } from '../../test/msw/server';
import { fixtureMe } from '../../../e2e/runner/fixtures';
import type { SummarySubject } from './api';
import { SummarizeButton, SummaryCard } from './Summary';
import { useSummary } from './useSummary';

const root = '*/v1/orgs/:org';
const run = (id: string): SummarySubject => ({ kind: 'run', id });
const view = (text: string, more = {}) => ({
  text,
  created_at_ms: Date.now() - 5 * 60_000 - 1000,
  expires_at_ms: Date.now() + 600_000,
  cached: false,
  model: 'claude-haiku-5-5',
  cost_usd: 0.001,
  truncated: false,
  ...more,
});
const refuse = (status: number, code: string, more = {}) =>
  HttpResponse.json({ status, code, ...more }, { status });
const settings = (enabled: boolean) =>
  http.get(root + '/assistant', () =>
    HttpResponse.json({
      enabled: false,
      model: null,
      summaries: { enabled, model: enabled ? 'claude-haiku-5-5' : null },
    }),
  );
const saved = (answer: (url: URL) => Response) =>
  http.get(root + '/summaries', ({ request }) => answer(new URL(request.url)));

type Body = { subject: SummarySubject; refresh: boolean };
/** Holds each POST until the test answers it. */
function pending() {
  const calls: { body: Body; signal: AbortSignal; answer: (response: Response) => void }[] = [];
  server.use(
    http.post(root + '/summaries', async ({ request }) => {
      const body = (await request.json()) as Body;
      return new Promise<Response>((answer) =>
        calls.push({ body, signal: request.signal, answer }),
      );
    }),
  );
  return calls;
}

function Page({ subject }: { subject: SummarySubject }) {
  const state = useSummary(subject);
  return (
    <main>
      <h1>Page</h1>
      <SummarizeButton state={state} />
      <SummaryCard state={state} />
    </main>
  );
}
function mount(subject = run('a')) {
  const client = new QueryClient();
  const page = (subject: SummarySubject) => (
    <QueryClientProvider client={client}>
      <Page subject={subject} />
    </QueryClientProvider>
  );
  const { rerender, ...rest } = render(page(subject));
  return {
    ...rest,
    user: userEvent.setup(),
    show: (next: SummarySubject) => rerender(page(next)),
  };
}
const summarize = () => screen.findByRole('button', { name: 'Summarize' });

beforeEach(() => {
  sessionStore.setCookieSession();
  server.use(
    http.get('*/v1/me', () => HttpResponse.json(fixtureMe)),
    settings(true),
    saved(() => refuse(404, 'resource.not_found')),
  );
});
afterEach(() => sessionStore.clearCookieSession());

it('is absent while summaries are off, and asks for nothing', async () => {
  const read = vi.fn();
  const asked = vi.fn();
  server.use(
    http.get(root + '/assistant', () => {
      asked();
      return HttpResponse.json({ enabled: true, summaries: { enabled: false, model: null } });
    }),
    saved(() => {
      read();
      return HttpResponse.json(view('Old'));
    }),
  );
  mount();
  await waitFor(() => expect(asked).toHaveBeenCalled());
  await act(async () => {});
  expect(screen.queryByRole('button')).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

it('shows a saved summary on load without a model call or an announcement', async () => {
  const calls = pending();
  server.use(
    saved((url) => {
      expect(Object.fromEntries(url.searchParams)).toEqual({ kind: 'run', id: 'a' });
      return HttpResponse.json(view('It **passed**.', { truncated: true }));
    }),
  );
  const { container } = mount();
  expect(await screen.findByText('passed')).toBeVisible();
  expect(screen.getByText(/Summarized 5 min ago · claude-haiku-5-5/)).toHaveTextContent(
    /Part of this page was left out/,
  );
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  expect(calls).toHaveLength(0);
  await expectNoAxeViolations(container);
});

it('works by keyboard, keeps focus, announces the result and returns focus on dismiss', async () => {
  const calls = pending();
  const { user } = mount();
  const button = await summarize();
  button.focus();
  await user.keyboard('{Enter}');
  expect(button).toHaveTextContent('Summarizing…');
  expect(screen.getByRole('status')).toHaveTextContent('Summarizing…');
  await user.keyboard('{Enter}');
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]!.body).toEqual({ subject: run('a'), refresh: false });
  calls[0]!.answer(HttpResponse.json(view('All steps passed.', { created_at_ms: Date.now() })));
  expect(await screen.findByText('All steps passed.')).toBeVisible();
  expect(screen.getByText(/Summarized just now/)).not.toHaveTextContent(/left out/);
  expect(screen.getByRole('status')).toHaveTextContent('Summary ready.');
  expect(button).toHaveFocus();
  await user.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(screen.queryByText('All steps passed.')).toBeNull();
  expect(button).toHaveFocus();
});

it('shows only safe Markdown', async () => {
  server.use(
    saved(() =>
      HttpResponse.json(
        view('![pixel](https://evil.test/p.png) [out](https://evil.test) [run](/x/exe_1)'),
      ),
    ),
  );
  mount();
  expect(await screen.findByRole('link', { name: 'run' })).toHaveAttribute(
    'href',
    location.origin + '/x/exe_1',
  );
  expect(screen.getAllByRole('link')).toHaveLength(1);
  expect(screen.queryByRole('img')).toBeNull();
});

it('keeps the old summary when a refresh fails, then replaces it', async () => {
  server.use(saved(() => HttpResponse.json(view('Old text'))));
  const calls = pending();
  const { user } = mount();
  await user.click(await screen.findByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]!.body.refresh).toBe(true);
  expect(screen.getByText('Old text')).toBeVisible();
  calls[0]!.answer(refuse(503, 'assistant.model_unavailable'));
  expect(await screen.findByRole('alert')).toHaveTextContent('Try again shortly');
  expect(screen.getByText('Old text')).toBeVisible();
  const again = screen.getByRole('button', { name: 'Try again' });
  expect(again).toHaveFocus();
  await user.click(again);
  await waitFor(() => expect(calls).toHaveLength(2));
  calls[1]!.answer(HttpResponse.json(view('New text')));
  expect(await screen.findByText('New text')).toBeVisible();
  expect(screen.queryByText('Old text')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each([
  [409, 'summaries.disabled', {}, /Summaries are off.*administrator/],
  [429, 'summaries.busy', {}, /Too many summaries.*try again/],
  [429, 'assistant.budget_reached', { budget: 'assistant_user:day' }, /You reached your daily/],
  [429, 'assistant.budget_reached', { budget: 'assistant:day' }, /Your organization.*daily/],
  [429, 'assistant.budget_reached', { budget: 'assistant:month' }, /organization.*monthly/],
  [429, 'assistant.budget_reached', { budget: 'group:month' }, /runner.*monthly/],
  [429, 'assistant.budget_reached', {}, /A spending limit.*administrator/],
  [422, 'assistant.profile_unavailable', {}, /model for summaries is unavailable/],
  [503, 'assistant.model_unavailable', {}, /busy or unavailable/],
  [502, 'assistant.model_failed', {}, /could not be made/],
  [404, 'resource.not_found', {}, /no longer have access/],
  [403, 'auth.forbidden', {}, /no longer have access/],
])('explains %s %s %o', async (status, code, more, text) => {
  server.use(http.post(root + '/summaries', () => refuse(status, code, more)));
  const { user } = mount();
  await user.click(await summarize());
  expect(await screen.findByRole('alert')).toHaveTextContent(text);
  expect(screen.getByRole('button', { name: 'Summarize' })).toBeVisible();
});

it('never shows one subject on another when switching quickly, and cancels the old request', async () => {
  const calls = pending();
  const { user, show } = mount();
  await user.click(await summarize());
  await waitFor(() => expect(calls).toHaveLength(1));
  show(run('b'));
  expect(calls[0]!.signal.aborted).toBe(true);
  expect(screen.getByRole('button', { name: 'Summarize' })).toBeVisible();
  await user.click(await summarize());
  await waitFor(() => expect(calls).toHaveLength(2));
  show(run('c'));
  show(run('b'));
  expect(calls[1]!.signal.aborted).toBe(true);
  await user.click(await summarize());
  await waitFor(() => expect(calls).toHaveLength(3));
  calls[2]!.answer(HttpResponse.json(view('About b')));
  calls[1]!.answer(HttpResponse.json(view('Late b')));
  calls[0]!.answer(HttpResponse.json(view('About a')));
  expect(await screen.findByText('About b')).toBeVisible();
  await act(async () => {});
  expect(screen.queryByText(/About a|Late b/)).toBeNull();
  show(run('a'));
  expect(screen.queryByText('About b')).toBeNull();
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
});

it('drops a failure with its subject', async () => {
  server.use(http.post(root + '/summaries', () => refuse(502, 'assistant.model_failed')));
  const { user, show } = mount();
  await user.click(await summarize());
  expect(await screen.findByRole('alert')).toBeVisible();
  show(run('b'));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('does not let a slow read of the saved summary replace a new one', async () => {
  let release = () => {};
  server.use(
    http.get(root + '/summaries', async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return refuse(404, 'resource.not_found');
    }),
    http.post(root + '/summaries', () => HttpResponse.json(view('Fresh'))),
  );
  const { user } = mount();
  await user.click(await summarize());
  expect(await screen.findByText('Fresh')).toBeVisible();
  release();
  await act(async () => {});
  expect(screen.getByText('Fresh')).toBeVisible();
});

it('cancels on dismiss and on unmount', async () => {
  const calls = pending();
  const { user, unmount } = mount();
  await user.click(await summarize());
  await waitFor(() => expect(calls).toHaveLength(1));
  await user.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(calls[0]!.signal.aborted).toBe(true);
  expect(screen.queryByText('Summary')).toBeNull();
  await user.click(await summarize());
  await waitFor(() => expect(calls).toHaveLength(2));
  unmount();
  expect(calls[1]!.signal.aborted).toBe(true);
});
