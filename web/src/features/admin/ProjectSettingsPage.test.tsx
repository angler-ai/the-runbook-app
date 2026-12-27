import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { tokenStore, sessionStore } from '../../api/token-store';
import { expectNoAxeViolations } from '../../test/axe';
import { server } from '../../test/msw/server';
import { OrgProvider } from '../context/OrgContext';
import { ProjectSettingsPage } from './ProjectSettingsPage';

afterEach(() => tokenStore.clear());

const meAdmin = {
  user: { id: 'usr_admin', name: 'Admin Alice' },
  org: { id: 'org_1', title: 'Acme Corp', role: 'owner' },
  teams: [],
  credential: {
    kind: 'personal',
    actor_kind: 'human',
    scopes: ['runbooks:read', 'executions:read', 'project:admin'],
    projects: null,
    expires_at_ms: Date.now() + 3_600_000,
  },
};

const meViewer = {
  user: { id: 'usr_dev', name: 'Dev David' },
  org: { id: 'org_1', title: 'Acme Corp', role: 'member' },
  teams: [],
  credential: {
    kind: 'personal',
    actor_kind: 'human',
    scopes: ['runbooks:read'],
    projects: null,
    expires_at_ms: Date.now() + 3_600_000,
  },
};

const sampleProjectMembers = [
  { user_id: 'usr_admin', role: 'admin' as const },
  { user_id: 'usr_dev', role: 'editor' as const },
];

const sampleUsers = [
  { id: 'usr_admin', name: 'Admin Alice', active: true, role: 'owner' as const },
  { id: 'usr_dev', name: 'Dev David', active: true, role: 'member' as const },
  { id: 'usr_other', name: 'Other Oliver', active: true, role: 'member' as const },
];

function setupHandlers(me = meAdmin) {
  server.use(
    http.get('*/.well-known/runbook', () =>
      HttpResponse.json({ auth: { methods: ['email_code'] } }),
    ),
    http.get('*/v1/me', () => HttpResponse.json(me)),
    http.get('*/v1/orgs', () =>
      HttpResponse.json({ items: [{ id: 'org_1', title: 'Acme Corp' }], next_cursor: null }),
    ),
    http.get('*/v1/orgs/:org/projects', () =>
      HttpResponse.json({
        items: [{ id: 'prj_1', org_id: 'org_1', slug: 'prod', title: 'Production' }],
        next_cursor: null,
      }),
    ),
    http.get('*/v1/orgs/:org/users', () =>
      HttpResponse.json({ items: sampleUsers, next_cursor: null }),
    ),
    http.get('*/v1/orgs/:org/teams', () => HttpResponse.json({ items: [], next_cursor: null })),
    http.get('*/v1/projects/:p/members', () =>
      HttpResponse.json({ items: sampleProjectMembers, next_cursor: null }),
    ),
  );
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <OrgProvider>
        <ProjectSettingsPage />
      </OrgProvider>
    </QueryClientProvider>,
  );
}

describe('ProjectSettingsPage', () => {
  it('renders project members for a project admin, passing axe check', async () => {
    tokenStore.set('trb_pat_admin');
    setupHandlers(meAdmin);
    const { container } = renderPage();

    expect(
      await screen.findByRole('heading', { name: /production settings/i }),
    ).toBeInTheDocument();
    expect(await screen.findByText('Admin Alice')).toBeInTheDocument();
    expect(screen.getByText('Dev David')).toBeInTheDocument();

    await expectNoAxeViolations(container);
  });

  it('shows refusal message when token lacks project:admin scope, passing axe check', async () => {
    tokenStore.set('trb_pat_viewer');
    setupHandlers(meViewer);
    const { container } = renderPage();

    expect(
      await screen.findByRole('heading', { name: /production settings/i }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/Sign in with email or Google to manage project settings/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add project member/i })).not.toBeInTheDocument();

    await expectNoAxeViolations(container);
  });

  it('removes a project member', async () => {
    tokenStore.set('trb_pat_admin');
    setupHandlers(meAdmin);
    let fail = true;
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let revokedUser: string | null = null;
    server.use(
      http.delete('*/v1/projects/:p/members/:user', async ({ params }) => {
        if (fail) return HttpResponse.json({ code: 'conflict' }, { status: 409 });
        await pending;
        revokedUser = String(params.user);
        return new HttpResponse(null, { status: 204 });
      }),
    );

    renderPage();
    expect(await screen.findByText('Dev David')).toBeInTheDocument();

    const user = userEvent.setup();
    const removeBtn = screen.getByRole('button', { name: /remove dev david from project/i });
    await user.click(removeBtn);

    const dialog = screen.getByRole('alertdialog', { name: /remove dev david/i });
    expect(revokedUser).toBeNull();
    const confirm = within(dialog).getByRole('button', { name: 'Remove' });
    await user.click(confirm);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/conflict/i);
    fail = false;
    await user.click(confirm);
    expect(confirm).toBeDisabled();
    finish();
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    await waitFor(() => expect(revokedUser).toBe('usr_dev'));
  });
});

it('shows the last Git position, an open PR and detached runbooks', async () => {
  tokenStore.set('trb_pat_admin');
  setupHandlers();
  server.use(
    http.get('*/v1/projects/prj_1/git/status', () =>
      HttpResponse.json({
        last_accepted: { branch: 'main', commit_sha: 'c123456', accepted_at_ms: 0 },
        active_proposals: {
          items: [
            {
              proposal_id: 'proposal',
              slug: 'deploy',
              summary: 'Updated deploy',
              revision: 2,
              delivery_due: true,
              receipt: {
                pull_request: { id: '12', url: 'https://github.com/example/runbooks/pull/12' },
              },
            },
            {
              proposal_id: 'bad-link',
              slug: 'malformed',
              summary: 'Malformed link',
              receipt: { pull_request: { id: '13', url: 'javascript:alert(1)' } },
            },
          ],
        },
        detached_runbooks: { items: [{ runbook_id: 'rb_detached', slug: 'local-deploy' }] },
      }),
    ),
  );
  renderPage();
  expect(await screen.findByText(/main · c123456/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Pull request #12' })).toHaveAttribute(
    'href',
    'https://github.com/example/runbooks/pull/12',
  );
  expect(screen.queryByRole('link', { name: 'Pull request #13' })).toBeNull();
  expect(screen.getByText('Revision 2 awaiting CI')).toBeVisible();
  expect(screen.getByText('local-deploy')).toBeVisible();
});

it('sends an explicit null to clear the function limit from a browser session', async () => {
  const user = userEvent.setup();
  sessionStore.setCookieSession();
  try {
    setupHandlers();
    const path = '*/v1/orgs/:org/projects/:project/function-capacity';
    const changes: unknown[] = [];
    server.use(
      http.get(path, () => HttpResponse.json({ slots: 3 })),
      http.put(path, async ({ request }) => {
        changes.push(await request.json());
        return HttpResponse.json({ slots: null });
      }),
    );
    renderPage();
    const input = await screen.findByDisplayValue('3');
    await user.clear(input);
    await user.click(screen.getByRole('button', { name: 'Save limit' }));
    await waitFor(() => expect(changes).toEqual([{ slots: null }]));
  } finally {
    sessionStore.clearCookieSession();
  }
});

it('fences typed project variable edits and retains the value on conflict', async () => {
  tokenStore.set('trb_pat_admin');
  setupHandlers();
  let sent: unknown;
  server.use(
    http.get('*/v1/projects/:p/vars', () =>
      HttpResponse.json(
        { declarations: { count: { type: 'integer' } }, values: { count: 2 } },
        { headers: { ETag: '"vars-1"' } },
      ),
    ),
    http.put('*/v1/projects/:p/vars/count', async ({ request }) => {
      sent = [request.headers.get('if-match'), await request.json()];
      return HttpResponse.json({ code: 'vars.revision_mismatch' }, { status: 412 });
    }),
  );
  renderPage();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Edit count' }));
  const field = screen.getByLabelText('Value (JSON)');
  await user.clear(field);
  await user.type(field, '7');
  await user.click(screen.getByRole('button', { name: 'Save variable' }));
  expect(await screen.findByText(/Variables changed/)).toBeVisible();
  expect(field).toHaveValue('7');
  expect(sent).toEqual(['"vars-1"', { declaration: { type: 'integer' }, value: 7 }]);
});
