import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { createBrowserHistory } from '@tanstack/react-router';
import { http, HttpResponse } from 'msw';
import { App } from '../../App';
import { sessionStore } from '../../api/token-store';
import { createAppRouter } from '../../routes/router';
import { server } from '../../test/msw/server';
import * as f from '../../../e2e/runner/fixtures';

const agentPath = `/projects/${f.project.id}/agents/${f.agent.id}`;
const root = '/runner/' + f.group;
const proxy = '*/v1/runners/:install/proxy/runner/v1';
const reads: Record<string, unknown> = {
  '/policy': f.policy,
  '/profiles': { items: [f.profile] },
  '/providers': { items: [f.provider] },
  '/environments': { items: [f.environment] },
  ['/environments/' + f.environment.id]: f.environment,
  '/credentials': { items: [f.credentialRow] },
  [agentPath]: f.agent,
  [agentPath + '/activity']: { recent: [] },
};
let history: ReturnType<typeof createBrowserHistory>;
afterEach(() => {
  history.destroy();
  sessionStore.clearCookieSession();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});
function open(path: string) {
  sessionStore.setCookieSession();
  server.use(
    http.get('*/v1/me', () => HttpResponse.json(f.fixtureMe)),
    http.get('*/v1/orgs', () => HttpResponse.json({ items: [f.fixtureMe.org] })),
    http.get('*/v1/orgs/:org/projects', () => HttpResponse.json({ items: [f.fixtureProject] })),
    http.get('*/v1/orgs/:org/runner', () => HttpResponse.json(f.fixtureStatus)),
    http.get(proxy + '/*', ({ request }) =>
      HttpResponse.json(
        reads[new URL(request.url).pathname.split('/proxy/runner/v1')[1]!] ?? { items: [] },
      ),
    ),
    http.get('*/v1/*', () => HttpResponse.json({ items: [] })),
  );
  window.history.replaceState(null, '', root + path);
  history = createBrowserHistory();
  const router = createAppRouter(history);
  render(<App router={router} />);
  return vi.spyOn(window, 'confirm').mockReturnValue(false);
}
function blocked() {
  return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
}
test('agent edits survive tabs and guard navigation until saved', async () => {
  const confirm = open('/agents/operations/agent_sample?tab=configuration');
  server.use(http.patch(proxy + agentPath, () => HttpResponse.json(f.agent)));
  const input = await screen.findByLabelText('Description');
  expect(blocked()).toBe(false);
  fireEvent.change(input, { target: { value: 'Draft' } });
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Activity' }));
  await waitFor(() => expect(input).not.toBeVisible());
  expect(confirm).not.toHaveBeenCalled();
  expect(input).toBeInTheDocument();
  expect(blocked()).toBe(true);
  history.push(root + '/policy');
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Configuration' }));
  await waitFor(() => expect(screen.getByLabelText('Description')).toBeVisible());
  expect(screen.getByLabelText('Description')).toHaveValue('Draft');
  fireEvent.click(screen.getByRole('button', { name: 'Save configuration' }));
  await screen.findByText('Configuration saved.');
  expect(blocked()).toBe(false);
  history.push(root + '/policy');
  await screen.findByRole('heading', { name: 'Organization budgets' });
  expect(confirm).toHaveBeenCalledOnce();
});
test('policy guards changed values and discarding releases the guard', async () => {
  const confirm = open('/policy');
  const cap = await screen.findByRole('textbox', { name: 'Operations monthly cap' });
  expect(blocked()).toBe(false);
  fireEvent.change(cap, { target: { value: '350' } });
  expect(blocked()).toBe(true);
  history.push(root + '/overview');
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  fireEvent.change(cap, { target: { value: '400' } });
  expect(blocked()).toBe(false);
  fireEvent.change(cap, { target: { value: '350' } });
  confirm.mockReturnValue(true);
  history.push(root + '/overview');
  await waitFor(() => expect(cap).not.toBeInTheDocument());
  expect(blocked()).toBe(false);
  expect(confirm).toHaveBeenCalledTimes(2);
});
test('saving policy clears the guard and leaves stored credential age untouched', async () => {
  open('/policy');
  let saved: Record<string, unknown> = {};
  server.use(
    http.put(proxy + '/policy', async ({ request }) => {
      saved = (await request.json()) as Record<string, unknown>;
      return HttpResponse.json({ ...f.policy, ...saved });
    }),
  );
  const cap = await screen.findByRole('textbox', { name: 'Operations monthly cap' });
  expect(screen.queryByLabelText(/maximum credential age/i)).toBeNull();
  fireEvent.change(cap, { target: { value: '350' } });
  expect(blocked()).toBe(true);
  fireEvent.click(screen.getAllByRole('button', { name: 'Save limits' })[0]!);
  await screen.findByText('Limits saved.');
  expect(saved).not.toHaveProperty('credential_max_age_days');
  expect({ ...f.policy, ...saved }.credential_max_age_days).toBe(90);
  expect(blocked()).toBe(false);
});
test('environment edits guard navigation until saved', async () => {
  const path = '/environments/' + f.environment.id;
  const confirm = open(path);
  server.use(http.patch(proxy + path, () => HttpResponse.json(f.environment)));
  const name = await screen.findByLabelText('Environment name');
  expect(blocked()).toBe(false);
  const egress = screen.getByLabelText('Set an explicit host allow-list');
  fireEvent.click(egress);
  expect(blocked()).toBe(true);
  fireEvent.click(egress);
  expect(blocked()).toBe(false);
  const source = screen.getByLabelText('Image source');
  const original = (source as HTMLSelectElement).value;
  fireEvent.change(source, { target: { value: original === 'custom' ? 'default' : 'custom' } });
  expect(blocked()).toBe(true);
  fireEvent.change(source, { target: { value: original } });
  expect(blocked()).toBe(false);
  fireEvent.change(name, { target: { value: 'Renamed' } });
  expect(blocked()).toBe(true);
  history.push(root + '/policy');
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(name).toHaveValue('Renamed');
  fireEvent.click(screen.getByRole('button', { name: 'Save environment' }));
  await screen.findByText('Environment saved.');
  expect(blocked()).toBe(false);
});
