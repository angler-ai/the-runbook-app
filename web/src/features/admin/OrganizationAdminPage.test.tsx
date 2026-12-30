import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../api/client';
import { sessionStore, tokenStore } from '../../api/token-store';
import { expectNoAxeViolations } from '../../test/axe';
import { server } from '../../test/msw/server';
import { OrgProvider } from '../context/OrgContext';
import { friendlyAdminError } from './hooks';
import { OrganizationAdminPage } from './OrganizationAdminPage';
import { TestRouter } from '../../test/router';

afterEach(() => {
  tokenStore.clear();
  sessionStore.clearCookieSession();
});

const meOwner = {
  user: { id: 'usr_admin', name: 'Admin Alice' },
  org: { id: 'org_1', title: 'Acme Corp', role: 'owner' },
  teams: [],
  credential: {
    kind: 'personal',
    actor_kind: 'human',
    scopes: ['runbooks:read', 'executions:read', 'tokens:manage', 'project:admin'],
    projects: null,
    expires_at_ms: Date.now() + 3_600_000,
  },
};

const meMember = {
  user: { id: 'usr_member', name: 'Regular Bob' },
  org: { id: 'org_1', title: 'Acme Corp', role: 'member' },
  teams: [],
  credential: {
    kind: 'personal',
    actor_kind: 'human',
    scopes: ['runbooks:read', 'executions:read'],
    projects: null,
    expires_at_ms: Date.now() + 3_600_000,
  },
};

const sampleUsers = [
  { id: 'usr_admin', name: 'Admin Alice', active: true, role: 'owner' },
  { id: 'usr_dev', name: 'Dev David', active: true, role: 'member' },
  { id: 'usr_inactive', name: 'Old Ian', active: false, role: 'member' },
];

const sampleInvitations = [
  {
    id: 'inv_1',
    email: 'newhire@example.com',
    role: 'member',
    projects: [{ project: 'prj_1', role: 'editor' }],
    state: 'pending',
    created_at_ms: Date.now() - 3600000,
    expires_at_ms: Date.now() + 86400000 * 6,
    invited_by: 'usr_admin',
  },
];

const sampleTeams = [{ id: 'team_infra', slug: 'infra', title: 'Infrastructure', org_id: 'org_1' }];

const sampleTeamMembers = [{ user_id: 'usr_admin' }];

const sampleTokens = [
  {
    id: 'tok_svc_1',
    kind: 'service',
    name: 'Deployer Daemon',
    trigger: { runbook_id: 'rb_1', trigger: 'on_alert' },
    role: 'admin',
    projects: ['prj_1'],
    scopes: ['runbooks:read', 'executions:start'],
    expires_at_ms: Date.now() + 86400000 * 30,
    created_at_ms: Date.now() - 3600000,
    last_used_at_ms: Date.now() - 60000,
  },
  {
    id: 'tok_pat_1',
    kind: 'personal',
    name: 'Alice CLI',
    role: null,
    projects: null,
    scopes: ['runbooks:read'],
    expires_at_ms: null,
    created_at_ms: Date.now() - 3600000,
    last_used_at_ms: null,
  },
];

function setupHandlers(me = meOwner) {
  server.use(
    http.get('*/.well-known/runbook', () =>
      HttpResponse.json({ auth: { methods: ['email_code'] } }),
    ),
    http.get('*/v1/me', () => HttpResponse.json(me)),
    http.get('*/v1/orgs', () =>
      HttpResponse.json({ items: [{ id: 'org_1', title: 'Acme Corp' }], next_cursor: null }),
    ),
    http.get('*/v1/meta', () => HttpResponse.json({ capabilities: { v07_formats: true } })),
    http.get('*/v1/orgs/:org/agent-actions', () =>
      HttpResponse.json({ agent_everyday_actions: false }),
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
    http.get('*/v1/orgs/:org/teams', () =>
      HttpResponse.json({ items: sampleTeams, next_cursor: null }),
    ),
    http.get('*/v1/orgs/:org/teams/:team/members', () =>
      HttpResponse.json({ items: sampleTeamMembers, next_cursor: null }),
    ),
    http.get('*/v1/orgs/:org/invitations', () =>
      HttpResponse.json({ items: sampleInvitations, next_cursor: null }),
    ),
    http.get('*/v1/projects/prj_1/runbooks', () =>
      HttpResponse.json({ items: [{ runbook_id: 'rb_1', slug: 'alerts', latest_version: 2 }] }),
    ),
    http.get('*/v1/tokens', () => HttpResponse.json({ items: sampleTokens, next_cursor: null })),
  );
}

function renderPage(props: Parameters<typeof OrganizationAdminPage>[0] = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <OrgProvider>
        <TestRouter>
          <OrganizationAdminPage {...props} />
        </TestRouter>
      </OrgProvider>
    </QueryClientProvider>,
  );
}

describe('OrganizationAdminPage', () => {
  it('renders members and pending invitations for an org owner, passing axe check', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    const { container } = renderPage();

    expect(
      await screen.findByRole('heading', { name: /^organization settings$/i }),
    ).toBeInTheDocument();
    expect(await screen.findByText('Admin Alice')).toBeInTheDocument();
    expect(screen.getByText('Dev David')).toBeInTheDocument();
    expect(screen.getByText('newhire@example.com')).toBeInTheDocument();
    expect(await screen.findByText('Production')).toHaveAttribute('title', 'prj_1');

    await expectNoAxeViolations(container);
  });

  it('shows "Ask an organization admin" when signed in as a non-admin member', async () => {
    tokenStore.set('trb_pat_member');
    setupHandlers(meMember);
    const { container } = renderPage();

    expect(
      await screen.findByRole('heading', { name: /ask an organization admin/i }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /invite member/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /service tokens/i })).not.toBeInTheDocument();

    await expectNoAxeViolations(container);
  });

  it('checks current ownership and confirms the expected role before changing it', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers({ ...meOwner, credential: { ...meOwner.credential, kind: 'session' } });
    const writes: unknown[] = [];
    server.use(
      http.get('*/v1/orgs/:org/users/:user/offboarding', () =>
        HttpResponse.json({
          items: [
            { id: 'rb1', kind: 'git', project: 'team', label: 'deploy', references: ['Dev David'] },
            { id: 'exe', kind: 'step', label: 'sr1', revision: 1 },
          ],
        }),
      ),
      http.put('*/v1/orgs/:org/users/:user/role', async ({ request }) => {
        writes.push(await request.json());
        return HttpResponse.json({ id: 'usr_dev', active: true, name: 'Dev David', role: 'admin' });
      }),
    );
    renderPage();
    const actor = userEvent.setup();
    await actor.click(await screen.findByRole('button', { name: 'Manage Dev David' }));
    expect(await screen.findByText('Review Git source')).toHaveAttribute(
      'href',
      '/p/team/runbooks/deploy?tab=source',
    );
    expect(screen.getByText('Open run')).toHaveAttribute('href', '/x/exe?step=sr1');
    expect(screen.queryByText('sr1')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reassign' })).toBeNull();
    await actor.click(screen.getByLabelText('Organization role'));
    await actor.click(await screen.findByRole('option', { name: 'Admin' }));
    await actor.click(screen.getByRole('button', { name: 'Change role' }));
    expect(writes).toHaveLength(0);
    await actor.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Change role' }),
    );
    await waitFor(() => expect(writes).toEqual([{ role: 'admin', expected_role: 'member' }]));
  });

  it('deactivates and reactivates a member', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    let patchedActive: boolean | null = null;
    server.use(
      http.patch('*/v1/orgs/:org/users/:user', async ({ request }) => {
        const body = (await request.json()) as { active: boolean };
        patchedActive = body.active;
        return HttpResponse.json({
          id: 'usr_dev',
          name: 'Dev David',
          active: body.active,
          role: 'member',
        });
      }),
    );

    renderPage();
    expect(await screen.findByText('Dev David')).toBeInTheDocument();

    const user = userEvent.setup();
    const deactivateBtn = screen.getByRole('button', { name: /deactivate/i });
    await user.click(deactivateBtn);
    await user.click(
      within(await screen.findByRole('alertdialog', { name: 'Deactivate Dev David?' })).getByRole(
        'button',
        { name: 'Deactivate' },
      ),
    );

    await waitFor(() => expect(patchedActive).toBe(false));
  });

  it('cancels without a write and keeps a failed deactivation open for retry', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    let calls = 0;
    let respond!: () => void;
    const response = new Promise<void>((resolve) => {
      respond = resolve;
    });
    server.use(
      http.patch('*/v1/orgs/:org/users/:user', async () => {
        calls++;
        await response;
        return HttpResponse.json({ code: 'auth.forbidden' }, { status: 403 });
      }),
    );
    renderPage();
    const user = userEvent.setup();
    const button = await screen.findByRole('button', { name: 'Deactivate' });
    await user.click(button);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(calls).toBe(0);
    await user.click(button);
    const dialog = within(await screen.findByRole('alertdialog'));
    const confirm = dialog.getByRole('button', { name: 'Deactivate' });
    await user.click(confirm);
    expect(confirm).toBeDisabled();
    respond();
    expect(await dialog.findByRole('alert')).toHaveTextContent(/permission/i);
    expect(calls).toBe(1);
  });
  it('revokes a pending invitation', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    let revokedInv: string | null = null;
    server.use(
      http.delete('*/v1/orgs/:org/invitations/:inv', ({ params }) => {
        revokedInv = String(params.inv);
        return new HttpResponse(null, { status: 204 });
      }),
    );

    renderPage();
    expect(await screen.findByText('newhire@example.com')).toBeInTheDocument();

    const user = userEvent.setup();
    const revokeBtn = screen.getByRole('button', {
      name: /revoke invitation for newhire@example.com/i,
    });
    await user.click(revokeBtn);
    await user.click(
      within(
        await screen.findByRole('alertdialog', {
          name: 'Revoke the invitation for newhire@example.com?',
        }),
      ).getByRole('button', { name: 'Revoke' }),
    );

    await waitFor(() => expect(revokedInv).toBe('inv_1'));
  });

  it('navigates to Teams tab, adds and removes team member', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    let removedUser: string | null = null;

    server.use(
      http.post('*/v1/orgs/:org/teams/:team/members', async ({ request }) => {
        const body = (await request.json()) as { user_id: string };
        return HttpResponse.json(body);
      }),
      http.delete('*/v1/orgs/:org/teams/:team/members/:user', ({ params }) => {
        removedUser = String(params.user);
        return new HttpResponse(null, { status: 204 });
      }),
    );

    renderPage();
    expect(await screen.findByText('Admin Alice')).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: /teams/i }));

    expect(await screen.findByRole('table', { name: 'Teams' })).toBeVisible();
    expect(await screen.findByText('Infrastructure')).toBeInTheDocument();
    expect(screen.getByText('infra')).toBeInTheDocument();

    expect(
      screen.getByRole('combobox', { name: 'Choose a member for Infrastructure' }),
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Add user to Infrastructure' })).toBeVisible();
    // Remove member
    const removeBtn = screen.getByRole('button', {
      name: /remove admin alice from infrastructure/i,
    });
    await user.click(removeBtn);
    await user.click(
      within(
        await screen.findByRole('alertdialog', { name: 'Remove Admin Alice from Infrastructure?' }),
      ).getByRole('button', { name: 'Remove' }),
    );
    await waitFor(() => expect(removedUser).toBe('usr_admin'));
  });

  it('navigates to Service Tokens tab and revokes a token', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    let revokedTokenId: string | null = null;

    server.use(
      http.delete('*/v1/tokens/:id', ({ params }) => {
        revokedTokenId = String(params.id);
        return new HttpResponse(null, { status: 204 });
      }),
    );

    renderPage();
    expect(await screen.findByText('Admin Alice')).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: /service tokens/i }));

    expect(await screen.findByText('Deployer Daemon')).toBeInTheDocument();
    expect(await screen.findByText('Production')).toHaveAttribute('title', 'prj_1');
    expect(await screen.findByRole('link', { name: 'alerts/on_alert' })).toHaveAttribute(
      'href',
      '/p/prod/runbooks/rb_1',
    );
    expect(screen.queryByText('Alice CLI')).not.toBeInTheDocument(); // Personal tokens filtered out

    const revokeBtn = screen.getByRole('button', { name: /revoke deployer daemon/i });
    await user.click(revokeBtn);
    await user.click(
      within(await screen.findByRole('alertdialog', { name: 'Revoke Deployer Daemon?' })).getByRole(
        'button',
        { name: 'Revoke' },
      ),
    );
    await waitFor(() => expect(revokedTokenId).toBe('tok_svc_1'));
  });

  it('shares paginated catalogs across tokens and explains archived, missing and inaccessible targets', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    const calls: string[] = [];
    const tokens = ['rb_1', 'rb_1', 'rb_old', 'rb_gone', 'rb_private', null].map((id, i) => ({
      ...sampleTokens[0],
      id: 'tok_' + i,
      name: 'Pipeline ' + i,
      project_id: i === 4 ? 'prj_2' : i === 5 ? 'prj_3' : 'prj_1',
      projects: [],
      trigger: id ? { runbook_id: id, trigger: 'start_' + i } : null,
    }));
    server.use(
      http.get('*/v1/orgs/:org/projects', () =>
        HttpResponse.json({
          items: [
            { id: 'prj_1', slug: 'prod', title: 'Production' },
            { id: 'prj_2', slug: 'private', title: 'Private' },
            { id: 'prj_3', slug: 'dev', title: 'Development' },
          ],
        }),
      ),
      http.get('*/v1/tokens', () => HttpResponse.json({ items: tokens })),
      http.get('*/v1/projects/:p/runbooks', ({ params, request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        calls.push(String(params.p) + '/' + (cursor ?? 'first'));
        if (params.p === 'prj_2') return HttpResponse.json({ code: 'forbidden' }, { status: 403 });
        return HttpResponse.json(
          cursor
            ? { items: [{ runbook_id: 'rb_1', slug: 'alerts' }] }
            : {
                items: [{ runbook_id: 'rb_old', slug: 'legacy', archived: true }],
                next_cursor: 'second',
              },
        );
      }),
    );
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: /service tokens/i }));
    expect(await screen.findByRole('link', { name: 'alerts/start_0' })).toHaveAttribute(
      'href',
      '/p/prod/runbooks/rb_1',
    );
    expect(screen.getByRole('link', { name: 'alerts/start_1' })).toBeVisible();
    expect(screen.getByRole('row', { name: /Pipeline 2/ })).toHaveTextContent(
      /legacy\/start_2.*archived/i,
    );
    const missing = screen.getByRole('row', { name: /Pipeline 3/ });
    expect(missing).toHaveTextContent(/rb_gone\/start_3.*deleted/i);
    expect(within(missing).queryByRole('link')).toBeNull();
    const denied = screen.getByRole('row', { name: /Pipeline 4/ });
    expect(denied).toHaveTextContent(/rb_private\/start_4.*no access/i);
    expect(within(denied).queryByRole('link')).toBeNull();
    expect(screen.getByText('No trigger restriction')).toBeVisible();
    expect(calls.sort()).toEqual(['prj_1/first', 'prj_1/second', 'prj_2/first']);
  });

  it('creates a service token limited to one webhook trigger', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    const bodies: Record<string, unknown>[] = [];
    server.use(
      http.get('*/v1/projects/prj_1/runbooks', () =>
        HttpResponse.json({
          items: [
            { runbook_id: 'rb_1', slug: 'alerts', latest_version: 2 },
            { runbook_id: 'rb_2', slug: 'scheduled', latest_version: 1 },
            { runbook_id: 'rb_3', slug: 'draft', latest_version: null },
          ],
        }),
      ),
      http.get('*/v1/projects/prj_1/runbooks/rb_1/triggers', () =>
        HttpResponse.json({ items: [{ id: 'on_alert' }, { id: 'on_deploy' }] }),
      ),
      http.get('*/v1/projects/prj_1/runbooks/rb_2/triggers', () =>
        HttpResponse.json({ items: [] }),
      ),
      http.post('*/v1/tokens', async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json(
          {
            token: {
              id: 'tok_svc_trigger',
              kind: 'service',
              name: 'Alerts',
              role: 'editor',
              projects: [],
              scopes: ['executions:start'],
              expires_at_ms: null,
              created_at_ms: Date.now(),
              last_used_at_ms: null,
              trigger: { runbook_id: 'rb_1', trigger: 'on_alert' },
            },
            secret: 'trb_svc_trigger-secret',
          },
          { status: 201 },
        );
      }),
    );
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: /service tokens/i }));
    await user.click(await screen.findByRole('button', { name: /new service token/i }));
    await user.type(await screen.findByLabelText(/token name/i), 'Alerts');
    const runbook = await screen.findByRole('combobox', { name: /runbook/i });
    await user.click(runbook);
    expect(screen.queryByRole('option', { name: 'draft' })).toBeNull();
    await user.click(await screen.findByRole('option', { name: 'alerts' }));
    await user.click(await screen.findByRole('combobox', { name: 'Webhook trigger' }));
    await user.click(await screen.findByRole('option', { name: 'on_deploy' }));
    await user.click(runbook);
    await user.click(screen.getByRole('option', { name: 'scheduled' }));
    expect(await screen.findByText(/no webhook triggers/i)).toBeVisible();
    expect(screen.getByRole('button', { name: /^create token$/i })).toBeDisabled();
    expect(bodies).toEqual([]);
    await user.click(runbook);
    await user.click(screen.getByRole('option', { name: 'alerts' }));
    expect(screen.getByRole('button', { name: /^create token$/i })).toBeDisabled();
    await user.click(await screen.findByRole('combobox', { name: 'Webhook trigger' }));
    await user.click(await screen.findByRole('option', { name: 'on_alert' }));
    expect(screen.getByRole('checkbox', { name: /runbooks:read/ })).not.toBeChecked();
    await user.click(screen.getByRole('button', { name: /^create token$/i }));
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({
      kind: 'service',
      scopes: ['executions:start'],
      trigger: { runbook: 'rb_1', trigger: 'on_alert' },
    });
    const dialog = await screen.findByRole('dialog', { name: 'Service token created' });
    const target = within(dialog).getByRole('link', { name: 'alerts/on_alert' });
    expect(target).toHaveAttribute('href', '/p/prod/runbooks/rb_1');
    expect(target).toHaveAttribute('target', '_blank');
  });

  it('keeps a restricted token blocked after switching projects until a new choice is made', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    server.use(
      http.get('*/v1/orgs/:org/projects', () =>
        HttpResponse.json({
          items: [
            { id: 'prj_1', org_id: 'org_1', slug: 'prod', title: 'Production' },
            { id: 'prj_2', org_id: 'org_1', slug: 'dev', title: 'Development' },
          ],
        }),
      ),
      http.get('*/v1/projects/prj_1/runbooks', () =>
        HttpResponse.json({ items: [{ runbook_id: 'rb_1', slug: 'alerts', latest_version: 1 }] }),
      ),
      http.get('*/v1/projects/prj_1/runbooks/rb_1/triggers', () =>
        HttpResponse.json({ code: 'forbidden' }, { status: 403 }),
      ),
      http.get('*/v1/projects/prj_2/runbooks', () => HttpResponse.json({ items: [] })),
    );
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: /service tokens/i }));
    await user.click(await screen.findByRole('button', { name: /new service token/i }));
    const book = await screen.findByRole('combobox', { name: /runbook/i });
    await user.click(book);
    await user.click(await screen.findByRole('option', { name: 'alerts' }));
    expect(await screen.findByText(/could not load webhook triggers/i)).toBeVisible();
    const submit = screen.getByRole('button', { name: /^create token$/i });
    expect(submit).toBeDisabled();
    await user.click(screen.getByRole('combobox', { name: 'Project' }));
    await user.click(await screen.findByRole('option', { name: 'Development' }));
    expect(await screen.findByText(/publish a runbook with a webhook trigger/i)).toBeVisible();
    expect(submit).toBeDisabled();
    await user.click(book);
    await user.click(screen.getByRole('option', { name: 'No trigger restriction' }));
    expect(submit).toBeEnabled();
  });

  it('shows refusal message on members and teams tabs when signed in with token lacking project:admin, passing axe check', async () => {
    tokenStore.set('trb_pat_no_admin');
    const meNoAdmin = {
      ...meOwner,
      credential: {
        ...meOwner.credential,
        scopes: ['runbooks:read', 'tokens:manage'],
      },
    };
    setupHandlers(meNoAdmin);
    const { container } = renderPage();

    expect(
      await screen.findByRole('heading', { name: /^organization settings$/i }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/Sign in with email or Google to manage organization settings/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /invite member/i })).not.toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: /teams/i }));
    expect(
      await screen.findByText(/Sign in with email or Google to manage organization settings/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /new team/i })).not.toBeInTheDocument();

    await expectNoAxeViolations(container);
  });

  it('shows refusal message on service tokens tab when signed in with token lacking tokens:manage, passing axe check', async () => {
    tokenStore.set('trb_pat_no_tokens');
    const meNoTokens = {
      ...meOwner,
      credential: {
        ...meOwner.credential,
        scopes: ['runbooks:read', 'project:admin'],
      },
    };
    setupHandlers(meNoTokens);
    const { container } = renderPage();

    expect(
      await screen.findByRole('heading', { name: /^organization settings$/i }),
    ).toBeInTheDocument();

    const user = userEvent.setup();
    const tab = await screen.findByRole('tab', { name: /service tokens/i });
    await user.click(tab);
    expect(
      await screen.findByText(/Sign in with email or Google to manage service tokens/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /new service token/i })).not.toBeInTheDocument();

    await expectNoAxeViolations(container);
  });
});

describe('a link to a tab this person cannot see', () => {
  const withoutScope = {
    ...meOwner,
    credential: { ...meOwner.credential, scopes: ['runbooks:read'] },
  };

  it.each(['slack-apps', 'runners', 'audit', 'no-such-tab'])(
    'opens Members for %s',
    async (tab) => {
      tokenStore.set('trb_pat_no_admin');
      setupHandlers(withoutScope);
      server.use(http.get('*/v1/orgs/:org/runner', () => HttpResponse.json({ status: 'none' })));
      renderPage({ search: { tab } });
      await waitFor(() =>
        expect(screen.getByRole('tab', { name: /members/i })).toHaveAttribute(
          'aria-selected',
          'true',
        ),
      );
      expect(screen.getByRole('tabpanel')).toHaveTextContent(/manage organization settings/);
    },
  );

  it('opens Slack apps for someone who can see it', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    renderPage({ search: { tab: 'slack-apps' } });
    expect(await screen.findByRole('tab', { name: 'Slack apps' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });
});

describe('OrganizationAdminPage MFA (J-3)', () => {
  it('lets an owner reset a member’s second factors after confirming', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    const resets: string[] = [];
    server.use(
      http.post('*/v1/orgs/:org/users/:user/mfa/reset', ({ params, request }) => {
        resets.push(`${String(params.user)} ${request.headers.get('x-runbook-csrf')}`);
        return HttpResponse.json({ reset: true });
      }),
    );
    renderPage();
    const user = userEvent.setup();
    expect(screen.queryByRole('button', { name: 'Reset MFA for Admin Alice' })).toBeNull();
    await user.click(await screen.findByRole('button', { name: 'Reset MFA for Dev David' }));
    const dialog = await screen.findByRole('alertdialog', {
      name: "Reset Dev David's second factors?",
    });
    expect(dialog).toHaveTextContent(/signs them out everywhere/);
    expect(resets).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Reset MFA' }));
    await waitFor(() => expect(resets).toEqual(['usr_dev 1']));
  });

  it('shows everyday actions read-only to admins while keeping MFA policy private', async () => {
    tokenStore.set('trb_pat_admin');
    setupHandlers({ ...meOwner, org: { ...meOwner.org, role: 'admin' } });
    renderPage();
    expect(await screen.findByRole('tab', { name: /members/i })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('tab', { name: 'Security' }));
    expect(
      await screen.findByRole('switch', { name: 'Everyday actions for agents' }),
    ).toBeDisabled();
    expect(screen.queryByText('Multi-factor sign-in')).toBeNull();
    expect(screen.queryByRole('button', { name: /reset mfa/i })).toBeNull();
  });
});

describe('OrganizationAdminPage runners (Task 16c)', () => {
  const meRunnerAdmin = {
    ...meOwner,
    credential: {
      ...meOwner.credential,
      scopes: [...meOwner.credential.scopes, 'runner:read', 'runner:admin'],
    },
  };
  const twoProjects = [
    { id: 'prj_1', org_id: 'org_1', slug: 'prod', title: 'Production' },
    { id: 'prj_2', org_id: 'org_1', slug: 'staging', title: 'Staging' },
  ];
  const runnerStatus = {
    install_id: 'ri_1',
    status: 'online',
    version: '0.1.3',
    contract_version: 2,
    last_heartbeat_at: Date.now(),
    groups: [
      {
        id: 'rg_native',
        name: 'default',
        kind: 'native',
        all_projects: true,
        projects: ['prj_1', 'prj_2'],
      },
      {
        id: 'rg_claude',
        name: 'Anthropic',
        kind: 'anthropic',
        all_projects: false,
        projects: ['prj_1'],
      },
    ],
    runners: [],
  };

  function renderRouted() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <OrgProvider>
          <TestRouter>
            <OrganizationAdminPage />
          </TestRouter>
        </OrgProvider>
      </QueryClientProvider>,
    );
  }

  /** While set, runner status reads wait for it (a slow refetch). */
  let statusGate: Promise<void> | null = null;

  function setupRunners(status: Record<string, unknown>, saved: unknown[] = []) {
    setupHandlers(meRunnerAdmin);
    server.use(
      http.get('*/v1/orgs/:org/projects', () =>
        HttpResponse.json({ items: twoProjects, next_cursor: null }),
      ),
      http.get('*/v1/orgs/:org/runner', async () => {
        await statusGate;
        return HttpResponse.json(status);
      }),
      http.get('*/v1/runners/:install/proxy/runner/v1/providers', () =>
        HttpResponse.json({ items: [{ id: 'p1', type: 'anthropic-api' }] }),
      ),
      // The core applies each save, so the refetched status shows it.
      http.put('*/v1/orgs/:org/runner/groups/:group/projects', async ({ request, params }) => {
        const body = (await request.json()) as { all?: true; project_ids?: string[] };
        saved.push({ group: params.group, body });
        const group = (
          status.groups as { id: string; all_projects: boolean; projects: string[] }[]
        ).find(({ id }) => id === params.group)!;
        group.all_projects = body.all === true;
        group.projects = body.all ? twoProjects.map(({ id }) => id) : body.project_ids!;
        return new HttpResponse(null, { status: 204 });
      }),
    );
  }

  it('uses the Runners tab without a redundant Runner link', async () => {
    tokenStore.set('trb_pat_owner');
    setupRunners(structuredClone(runnerStatus));
    const { container } = renderRouted();
    expect(await screen.findByRole('tab', { name: 'Runners' })).toBeVisible();
    expect(screen.getByRole('heading', { level: 1, name: 'Organization settings' })).toBeVisible();
    expect(screen.getByRole('table', { name: 'Members' })).toBeVisible();
    await userEvent.click(screen.getByRole('tab', { name: 'Projects' }));
    expect(await screen.findByRole('table', { name: 'Projects' })).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Runner' })).toBeNull();
    await expectNoAxeViolations(container);
  });

  it('org_settings_lists_runners_default_all_projects', async () => {
    tokenStore.set('trb_pat_owner');
    setupRunners(structuredClone(runnerStatus));
    const { container } = renderRouted();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: /runners/i }));
    const native = await screen.findByRole('group', { name: 'Runbook Runner' });
    expect(
      within(native).getByRole('checkbox', { name: 'Available to all projects' }),
    ).toBeChecked();
    expect(within(native).queryByRole('checkbox', { name: 'Production' })).toBeNull();
    expect(within(native).queryByRole('checkbox', { name: 'Staging' })).toBeNull();
    const claude = screen.getByRole('group', { name: 'Anthropic (Claude API)' });
    expect(
      within(claude).getByRole('checkbox', { name: 'Available to all projects' }),
    ).not.toBeChecked();
    expect(within(claude).getByRole('checkbox', { name: 'Production' })).toBeChecked();
    expect(within(claude).getByRole('checkbox', { name: 'Staging' })).not.toBeChecked();
    await expectNoAxeViolations(container);
  });

  it('toggling_a_project_off_saves_explicit_list', async () => {
    tokenStore.set('trb_pat_owner');
    const saved: unknown[] = [];
    const status = structuredClone(runnerStatus);
    // Staging was created after the last runner status refresh.
    status.groups[0]!.projects = ['prj_1'];
    setupRunners(status, saved);
    renderRouted();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: /runners/i }));
    const native = await screen.findByRole('group', { name: 'Runbook Runner' });
    await user.click(within(native).getByRole('checkbox', { name: 'Available to all projects' }));
    const staging = await within(native).findByRole('checkbox', { name: 'Staging' });
    expect(staging).toBeChecked();
    expect(within(native).getByRole('checkbox', { name: 'Production' })).toBeChecked();
    expect(saved.splice(0)).toEqual([
      { group: 'rg_native', body: { project_ids: ['prj_1', 'prj_2'] } },
    ]);
    await user.click(staging);
    // Turning a project off says what it affects before it saves.
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Turn off Runbook Runner for Staging?',
    });
    expect(dialog).toHaveTextContent(/stop getting new steps/);
    expect(dialog).toHaveTextContent(/steps already running finish/i);
    expect(saved).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Turn off' }));
    expect(
      await within(native).findByRole('checkbox', { name: 'Staging', checked: false }),
    ).toBeInTheDocument();
    expect(saved).toEqual([{ group: 'rg_native', body: { project_ids: ['prj_1'] } }]);
    // Turning one back on (or every project) saves without a confirmation.
    const claude = screen.getByRole('group', { name: 'Anthropic (Claude API)' });
    let release = () => {};
    statusGate = new Promise((resolve) => (release = resolve));
    await user.click(within(claude).getByRole('checkbox', { name: 'Staging' }));
    // Saved, but the status refetch hasn't landed: a second click can't act
    // on the old state.
    await waitFor(() => expect(saved).toHaveLength(2));
    const all = within(claude).getByRole('checkbox', { name: 'Available to all projects' });
    expect(all).toBeDisabled();
    await user.click(all);
    expect(saved).toHaveLength(2);
    statusGate = null;
    release();
    // Once the refetched status shows the change, the next click saves.
    await within(claude).findByRole('checkbox', { name: 'Staging', checked: true });
    expect(all).toBeEnabled();
    await user.click(all);
    expect(
      await within(claude).findByRole('checkbox', {
        name: 'Available to all projects',
        checked: true,
      }),
    ).toBeInTheDocument();
    expect(saved).toEqual([
      { group: 'rg_native', body: { project_ids: ['prj_1'] } },
      { group: 'rg_claude', body: { project_ids: ['prj_1', 'prj_2'] } },
      { group: 'rg_claude', body: { all: true } },
    ]);
  });

  it('section_hidden_without_runners', async () => {
    tokenStore.set('trb_pat_owner');
    setupRunners({
      install_id: null,
      status: 'none',
      version: null,
      contract_version: null,
      last_heartbeat_at: null,
      groups: [],
      runners: [],
    });
    renderRouted();
    expect(await screen.findByRole('tab', { name: /members/i })).toBeInTheDocument();
    await screen.findByRole('heading', { name: 'Set up a runner' });
    expect(screen.queryByRole('tab', { name: /runners/i })).toBeNull();
  });
});

it('lets only a browser owner enable and disable everyday actions with confirmed server state', async () => {
  sessionStore.setCookieSession();
  setupHandlers({ ...meOwner, credential: { ...meOwner.credential, kind: 'session' } });
  const writes: unknown[] = [];
  server.use(
    http.get('*/v1/orgs/:org/security', () => HttpResponse.json({ mfa_policy: 'off' })),
    http.get('*/v1/orgs/:org/git-publish-policy', () =>
      HttpResponse.json({ mode: 'required', revision: 0 }),
    ),
    http.put('*/v1/orgs/org_1/agent-actions', async ({ request }) => {
      const value = await request.json();
      writes.push(value);
      return HttpResponse.json(value);
    }),
  );
  renderPage();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('tab', { name: 'Security' }));
  const control = await screen.findByRole('switch', { name: 'Everyday actions for agents' });
  expect(control).not.toBeChecked();
  await user.click(control);
  await waitFor(() => expect(control).toBeChecked());
  await user.click(control);
  await waitFor(() => expect(control).not.toBeChecked());
  expect(writes).toEqual([{ agent_everyday_actions: true }, { agent_everyday_actions: false }]);
});

it('keeps the previous setting when MFA verification is still needed', async () => {
  sessionStore.setCookieSession();
  setupHandlers({ ...meOwner, credential: { ...meOwner.credential, kind: 'session' } });
  server.use(
    http.get('*/v1/orgs/:org/security', () => HttpResponse.json({ mfa_policy: 'off' })),
    http.get('*/v1/orgs/:org/git-publish-policy', () =>
      HttpResponse.json({ mode: 'required', revision: 0 }),
    ),
    http.put('*/v1/orgs/org_1/agent-actions', () =>
      HttpResponse.json(
        { code: 'auth.mfa_step_up', status: 403, fresh_minutes: 15 },
        { status: 403, headers: { 'Content-Type': 'application/problem+json' } },
      ),
    ),
  );
  renderPage();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('tab', { name: 'Security' }));
  const control = await screen.findByRole('switch', { name: 'Everyday actions for agents' });
  await user.click(control);
  expect(await screen.findByText(/Confirm it is you with a second factor/)).toBeVisible();
  expect(control).not.toBeChecked();
});

it('labels a project created by a sponsored agent', async () => {
  tokenStore.set('trb_pat_owner');
  setupHandlers();
  server.use(
    http.get('*/v1/orgs/:org/projects', () =>
      HttpResponse.json({
        items: [
          {
            id: 'prj_1',
            org_id: 'org_1',
            slug: 'prod',
            title: 'Production',
            agent_sponsor: 'usr_admin',
          },
        ],
        next_cursor: null,
      }),
    ),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <OrgProvider>
        <TestRouter>
          <OrganizationAdminPage />
        </TestRouter>
      </OrgProvider>
    </QueryClientProvider>,
  );
  await userEvent.click(await screen.findByRole('tab', { name: /projects/i }));
  expect(await screen.findByText('Created by an agent for Admin Alice')).toBeVisible();
});

it('lets a browser-session owner change Git approval with the policy ETag', async () => {
  sessionStore.setCookieSession();
  const writes: unknown[] = [];
  setupHandlers({ ...meOwner, credential: { ...meOwner.credential, kind: 'session' } });
  server.use(
    http.get('*/v1/orgs/:org/security', () => HttpResponse.json({ mfa_policy: 'off' })),
    http.get('*/v1/orgs/:org/git-publish-policy', () =>
      HttpResponse.json({ mode: 'required', revision: 0 }, { headers: { ETag: '"git-policy-0"' } }),
    ),
    http.put('*/v1/orgs/:org/git-publish-policy', async ({ request }) => {
      writes.push([request.headers.get('if-match'), await request.json()]);
      return HttpResponse.json(
        { mode: 'off', revision: 1 },
        { headers: { ETag: '"git-policy-1"' } },
      );
    }),
  );
  renderPage();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('tab', { name: 'Security' }));
  expect(
    await screen.findByRole('heading', { name: 'Publishing from Git needs approval' }),
  ).toBeVisible();
  await user.click(await screen.findByRole('button', { name: 'Turn off approval' }));
  expect(await screen.findByRole('button', { name: 'Require approval' })).toBeVisible();
  expect(writes).toEqual([['"git-policy-0"', { mode: 'off' }]]);
});

it.each([
  ['tokens.exceeds_caller', /permissions.*lifetime/i],
  ['auth.scope_missing', /scope/i],
  ['auth.mfa_step_up', /second factor/i],
  ['auth.forbidden', /do not have permission/i],
] as const)('explains a 403 with code %s', (code, message) => {
  expect(friendlyAdminError(new ApiError({ status: 403, code }))).toMatch(message);
});

describe('Git sync tokens', () => {
  it('sends a date by default and only opts out when Never expires is selected', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    const bodies: Record<string, unknown>[] = [];
    server.use(
      http.post('*/v1/tokens', async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>);
        return HttpResponse.json({ code: 'auth.forbidden' }, { status: 403 });
      }),
    );
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: /service tokens/i }));
    await user.click(await screen.findByRole('button', { name: /new git sync token/i }));
    await user.type(await screen.findByLabelText(/token name/i), 'Mirror CI');
    await user.click(screen.getByRole('checkbox', { name: /all projects/i }));
    const submit = screen.getByRole('button', { name: /^create token$/i });
    const lifetime = 180 * 86_400_000;
    const before = Date.now();
    await user.click(submit);
    await screen.findByRole('alert');
    expect(bodies[0]?.expires_at_ms).toBeGreaterThanOrEqual(before + lifetime);
    expect(bodies[0]?.expires_at_ms).toBeLessThanOrEqual(Date.now() + lifetime);
    expect(bodies[0]).not.toHaveProperty('never_expires');

    await user.click(screen.getByRole('combobox', { name: 'Expires' }));
    await user.click(await screen.findByRole('option', { name: 'Never expires' }));
    expect(screen.getByText(/until someone revokes it/i)).toBeVisible();
    await user.click(submit);
    await screen.findByRole('alert');
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toMatchObject({ kind: 'git_sync', all_projects: true, never_expires: true });
    expect(bodies[1]).not.toHaveProperty('expires_at_ms');
  });

  it('clears the one-time secret when the create dialog closes', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    const secret = ['trb', 'gsy', 'S'.repeat(43)].join('_');
    server.use(
      http.post('*/v1/tokens', () =>
        HttpResponse.json(
          {
            token: {
              id: 'tok_gsy_1',
              kind: 'git_sync',
              name: 'Mirror CI',
              scopes: ['runbooks:read', 'skills:read'],
              projects: null,
              all_projects: true,
              user_id: null,
              actor_kind: null,
              project_id: null,
              role: null,
              created_by: 'usr_admin',
              fresh_mfa_at_issue: true,
              created_at_ms: Date.now(),
              expires_at_ms: Date.now() + 86400000,
              last_used_at_ms: null,
            },
            secret,
          },
          { status: 201 },
        ),
      ),
    );
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: /service tokens/i }));
    await user.click(await screen.findByRole('button', { name: /new git sync token/i }));

    await user.type(await screen.findByLabelText(/token name/i), 'Mirror CI');
    await user.click(screen.getByRole('checkbox', { name: /all projects/i }));
    await user.click(screen.getByRole('button', { name: /^create token$/i }));

    const secretInput = (await screen.findByDisplayValue(secret)) as HTMLInputElement;
    expect(secretInput.value).toBe(secret);

    await user.click(screen.getByRole('button', { name: /^done$/i }));
    await waitFor(() => expect(screen.queryByDisplayValue(secret)).not.toBeInTheDocument());

    // Reopening shows the empty form, never the cached secret.
    await user.click(await screen.findByRole('button', { name: /new git sync token/i }));
    expect(await screen.findByLabelText(/token name/i)).toHaveValue('');
    expect(screen.queryByDisplayValue(secret)).not.toBeInTheDocument();
  });

  it('pages the token list beyond the first 100', async () => {
    tokenStore.set('trb_pat_owner');
    setupHandlers(meOwner);
    const firstPage = Array.from({ length: 100 }, (_, i) => ({
      id: `tok_svc_${i}`,
      kind: 'service',
      name: `Service ${i}`,
      role: 'viewer',
      projects: ['prod'],
      scopes: ['runbooks:read'],
      expires_at_ms: null,
      created_at_ms: Date.now(),
      last_used_at_ms: null,
    }));
    const cursors: (string | null)[] = [];
    server.use(
      http.get('*/v1/tokens', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        cursors.push(cursor);
        if (cursor === null) {
          return HttpResponse.json({ items: firstPage, next_cursor: 'tok_svc_99' });
        }
        return HttpResponse.json({
          items: [
            {
              id: 'tok_gsy_late',
              kind: 'git_sync',
              name: 'Mirror page two',
              role: null,
              projects: null,
              all_projects: true,
              scopes: ['runbooks:read', 'skills:read'],
              expires_at_ms: null,
              created_at_ms: Date.now(),
              last_used_at_ms: Date.now(),
            },
          ],
          next_cursor: null,
        });
      }),
    );
    renderPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('tab', { name: /service tokens/i }));
    const row = await screen.findByRole('row', { name: /Mirror page two/ });
    expect(within(row).getByText('Never')).toBeVisible();
    await user.click(within(row).getByRole('button', { name: 'Revoke Mirror page two' }));
    expect(
      await screen.findByRole('alertdialog', { name: 'Revoke Mirror page two?' }),
    ).toBeVisible();
    expect(cursors).toContain('tok_svc_99');
  });
});

it('moves open steps separately and keeps claims linked during offboarding', async () => {
  tokenStore.set('trb_pat_owner');
  setupHandlers({ ...meOwner, credential: { ...meOwner.credential, kind: 'session' } });
  const calls: { id: string; key: string | null; body: unknown }[] = [];
  server.use(
    http.get('*/v1/meta', () => HttpResponse.json({ capabilities: { recovery: true } })),
    http.get('*/v1/orgs/:org/users/:user/offboarding', () =>
      HttpResponse.json({
        items: [
          { kind: 'step', id: 'exe', label: 'sr1', revision: 4 },
          { kind: 'step', id: 'exe', label: 'sr2', revision: 5 },
          { kind: 'step', id: 'exe', label: 'sr3', revision: 6 },
          { kind: 'claim', id: 'exe', label: 'sr3' },
        ],
      }),
    ),
    http.get('*/v1/executions/:exe/document', () =>
      HttpResponse.json({
        header: { title: 'Evening deployment' },
        sections: [{ step_run_id: 'sr3', title: 'Review changes' }],
      }),
    ),
    http.post('*/v1/step-runs/:sr/reassign', async ({ params, request }) => {
      calls.push({
        id: String(params.sr),
        key: request.headers.get('idempotency-key'),
        body: await request.json(),
      });
      return params.sr === 'sr2'
        ? HttpResponse.json(
            { code: 'step.assignment_changed' },
            { status: 409, headers: { 'content-type': 'application/problem+json' } },
          )
        : HttpResponse.json({});
    }),
  );
  renderPage();
  const actor = userEvent.setup();
  await actor.click(await screen.findByRole('button', { name: 'Manage Dev David' }));
  expect(await screen.findByText('Release the claim before reassigning.')).toBeVisible();
  expect(await screen.findByText('Review changes')).toBeVisible();
  expect(
    screen
      .getAllByText('Evening deployment')
      .some((link) => link.getAttribute('href') === '/x/exe?step=sr3'),
  ).toBe(true);
  expect(screen.queryByText('sr3')).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Reassign' })).toHaveLength(2);
  await actor.click(screen.getByLabelText('Successor'));
  await actor.click(await screen.findByRole('option', { name: 'Admin Alice' }));
  const name = 'Reassign all open steps';
  await actor.click(screen.getByRole('button', { name }));
  await actor.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name }));
  expect(await screen.findByText('Reassigned to Admin Alice')).toBeVisible();
  expect(await screen.findByText('The assignment changed. Refresh and try again.')).toBeVisible();
  expect(calls.map((c) => c.id)).toEqual(['sr1', 'sr2']);
  expect(calls[0]!.body).toEqual({ revision: 4, to: 'user:usr_admin', reason: null });
  expect(calls[0]!.key).toBeTruthy();
  expect(calls[0]!.key).not.toEqual(calls[1]!.key);
  await actor.click(screen.getByRole('button', { name: 'Reassign' }));
  await actor.click(
    within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Reassign' }),
  );
  await waitFor(() => expect(calls.map((c) => c.id)).toEqual(['sr1', 'sr2', 'sr2']));
});

it('disables agent actions until the server supports 0.7.0 formats', async () => {
  sessionStore.setCookieSession();
  setupHandlers({ ...meOwner, credential: { ...meOwner.credential, kind: 'session' } });
  server.use(
    http.get('*/v1/meta', () => HttpResponse.json({ capabilities: {} })),
    http.get('*/v1/orgs/:org/security', () => HttpResponse.json({ mfa_policy: 'off' })),
    http.get('*/v1/orgs/:org/git-publish-policy', () =>
      HttpResponse.json({ mode: 'required', revision: 0 }),
    ),
  );
  renderPage();
  await userEvent.setup().click(await screen.findByRole('tab', { name: 'Security' }));
  expect(await screen.findByRole('switch', { name: 'Everyday actions for agents' })).toBeDisabled();
  expect(await screen.findByText(/0.7.0 formats/)).toBeVisible();
});
