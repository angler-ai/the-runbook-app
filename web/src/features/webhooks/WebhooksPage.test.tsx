import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { pagerDutyConnection } from '../../../../runner/packages/shared/src/connection-presets';
import failedSource from '../functions/templates/run_failed_page.py?raw';
import { sessionStore, tokenStore } from '../../api/token-store';
import { afterEach, describe, expect, it } from 'vitest';
import { expectNoAxeViolations } from '../../test/axe';
import { server } from '../../test/msw/server';
import { OrgProvider } from '../context/OrgContext';
import { FunctionWebhooks } from './FunctionWebhooks';
import { WebhooksPage } from './WebhooksPage';
import type { DeliveryView, WebhookView } from './hooks';

afterEach(() => tokenStore.clear());

const PRJ = 'prj_1';

const sampleWebhook1: WebhookView = {
  id: 'whk_111111111111',
  project_id: PRJ,
  name: 'Slack Alerts',
  url: 'https://hooks.slack.com/services/T00/B00/X00',
  events: ['*'],
  runbooks: [],
  tags: ['prod'],
  enabled: true,
  secret_rotated_at_ms: Date.now() - 3600000,
  previous_secret_expires_at_ms: null,
  failing_since_ms: null,
  disabled_at_ms: null,
  disabled_reason: null,
  admin_notice: null,
  created_at_ms: Date.now() - 86400000,
  updated_at_ms: Date.now() - 3600000,
};

const sampleWebhook2: WebhookView = {
  id: 'whk_222222222222',
  project_id: PRJ,
  name: 'PagerDuty',
  url: 'https://events.pagerduty.com/v2/enqueue',
  events: ['execution.failed'],
  runbooks: [],
  tags: [],
  enabled: false,
  secret_rotated_at_ms: Date.now() - 7200000,
  previous_secret_expires_at_ms: null,
  failing_since_ms: null,
  disabled_at_ms: Date.now() - 3600000,
  disabled_reason: 'Automatic disable after delivery failures',
  admin_notice: null,
  created_at_ms: Date.now() - 86400000,
  updated_at_ms: Date.now() - 3600000,
};

const sampleDelivery: DeliveryView = {
  id: 'del_111111111111',
  webhook_id: sampleWebhook1.id,
  event_type: 'execution.started',
  event_id: 'evt_1',
  created_at_ms: Date.now() - 60000,
  state: 'delivered',
  next_attempt_at_ms: null,
  failure: null,
  attempts: [
    {
      number: 1,
      at_ms: Date.now() - 60000,
      status: 200,
      latency_ms: 120,
      outcome: 'delivered',
      response_snippet: '{"ok":true}',
    },
  ],
};

function renderWebhooksPage(cookie = false) {
  if (cookie) sessionStore.setCookieSession();
  else tokenStore.set('trb_pat_test');
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <OrgProvider>
        <WebhooksPage projectId={PRJ} />
      </OrgProvider>
    </QueryClientProvider>,
  );
}

function baseHandlers(isAdmin = true) {
  return [
    http.get('*/v1/me', () =>
      HttpResponse.json({
        user: { id: 'usr_1', name: 'Alice' },
        org: { id: 'org_1', title: 'Acme', role: isAdmin ? 'admin' : 'member' },
        teams: [],
        credential: {
          kind: 'personal',
          actor_kind: 'human',
          scopes: isAdmin
            ? ['runbooks:read', 'webhooks:manage', 'project:admin']
            : ['runbooks:read'],
          projects: null,
          expires_at_ms: Date.now() + 3_600_000,
        },
      }),
    ),
    http.get('*/v1/orgs', () =>
      HttpResponse.json({ items: [{ id: 'org_1', title: 'Acme' }], next_cursor: null }),
    ),
    http.get('*/v1/orgs/:org/projects', () =>
      HttpResponse.json({
        items: [{ id: PRJ, org_id: 'org_1', slug: 'prod', title: 'Production' }],
        next_cursor: null,
      }),
    ),
    http.get('*/v1/orgs/:org/users', () => HttpResponse.json({ items: [], next_cursor: null })),
    http.get('*/v1/orgs/:org/teams', () => HttpResponse.json({ items: [], next_cursor: null })),
    http.get('*/v1/projects/:p/members', () =>
      HttpResponse.json({
        items: [{ user_id: 'usr_1', role: isAdmin ? 'admin' : 'viewer' }],
        next_cursor: null,
      }),
    ),
    http.get('*/v1/projects/:p/webhooks', () =>
      HttpResponse.json({
        items: [sampleWebhook1, sampleWebhook2],
        next_cursor: null,
      }),
    ),
    http.get('*/v1/projects/:p/webhooks/:id/deliveries', () =>
      HttpResponse.json({
        items: [sampleDelivery],
        next_cursor: null,
      }),
    ),
  ];
}

describe('WebhooksPage', () => {
  it('renders webhooks list and deliveries for an admin, passing axe check', async () => {
    server.use(...baseHandlers(true));

    const { container } = renderWebhooksPage();

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Webhooks' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^Slack Alerts/ })).toHaveAttribute(
        'aria-current',
        'true',
      );
      expect(screen.getByRole('button', { name: /^PagerDuty/ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Add webhook/i })).toBeInTheDocument();
    });

    // Check delivery log loaded for active webhook
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Slack Alerts' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Deliveries' })).toBeInTheDocument();
      expect(screen.getByText('execution.started')).toBeInTheDocument();
    });

    await expectNoAxeViolations(container);
  });

  it('selects a webhook by clicking anywhere on its row, the first one by default', async () => {
    server.use(...baseHandlers(true));
    renderWebhooksPage();
    expect(await screen.findByRole('heading', { name: 'Slack Alerts' })).toBeInTheDocument();
    // Details live in the main panel, not the list.
    expect(screen.getAllByText(sampleWebhook1.url)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /^PagerDuty/ }));
    expect(await screen.findByRole('heading', { name: 'PagerDuty' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^PagerDuty/ })).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(screen.getByText(sampleWebhook2.url)).toBeInTheDocument();
    expect(screen.queryByText(sampleWebhook1.url)).not.toBeInTheDocument();
  });

  it('shows clear refusal message when webhooks:manage scope is missing, passing axe check', async () => {
    server.use(...baseHandlers(false));

    const { container } = renderWebhooksPage();

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Webhooks' })).toBeInTheDocument();
      expect(
        screen.getByText(/Sign in with email or Google to manage webhooks/i),
      ).toBeInTheDocument();
    });

    expect(screen.queryByRole('button', { name: /Add webhook/i })).not.toBeInTheDocument();
    await expectNoAxeViolations(container);
  });

  it('renders empty state when there are no webhooks, passing axe check', async () => {
    server.use(
      ...baseHandlers(true).filter((h) => !String(h.info.path).includes('/webhooks')),
      http.get('*/v1/projects/:p/webhooks', () =>
        HttpResponse.json({ items: [], next_cursor: null }),
      ),
    );

    const { container } = renderWebhooksPage();

    await waitFor(() => {
      expect(screen.getByText('No webhooks configured')).toBeInTheDocument();
    });

    await expectNoAxeViolations(container);
  });

  it('sends a test ping to a webhook', async () => {
    let testCalled = false;
    server.use(
      ...baseHandlers(true),
      http.post('*/v1/projects/:p/webhooks/:id/test', () => {
        testCalled = true;
        return HttpResponse.json(sampleDelivery, { status: 202 });
      }),
    );

    renderWebhooksPage();

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Slack Alerts' })).toBeInTheDocument();
    });

    const testBtn = screen.getByRole('button', { name: /Send test event to Slack Alerts/i });
    await userEvent.click(testBtn);

    await waitFor(() => {
      expect(testCalled).toBe(true);
      expect(screen.getByText(/Test event sent to "Slack Alerts"/i)).toBeInTheDocument();
    });
  });

  it('rotates webhook secret and reveals new secret once', async () => {
    let rotatedCalled = false;
    server.use(
      ...baseHandlers(true),
      http.post('*/v1/projects/:p/webhooks/:id/rotate-secret', () => {
        rotatedCalled = true;
        return HttpResponse.json({
          webhook: sampleWebhook1,
          secret: 'whsec_new_super_secret_key_12345',
        });
      }),
    );

    renderWebhooksPage();

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Slack Alerts' })).toBeInTheDocument();
    });

    const rotateBtn = screen.getByRole('button', { name: /Rotate secret for Slack Alerts/i });
    await userEvent.click(rotateBtn);

    // Confirm dialog opened
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Rotate signing secret' })).toBeInTheDocument();
    });

    const confirmRotateBtn = screen.getByRole('button', { name: 'Rotate secret' });
    await userEvent.click(confirmRotateBtn);

    await waitFor(() => {
      expect(rotatedCalled).toBe(true);
      expect(screen.getByDisplayValue('whsec_new_super_secret_key_12345')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Copy new signing secret/i })).toBeInTheDocument();
    });
  });

  it('inspects delivery and triggers redeliver', async () => {
    let redeliverCalled = false;
    server.use(
      ...baseHandlers(true),
      http.post('*/v1/projects/:p/webhooks/:id/deliveries/:d/redeliver', () => {
        redeliverCalled = true;
        return HttpResponse.json(sampleDelivery, { status: 202 });
      }),
    );

    renderWebhooksPage();

    await waitFor(() => {
      expect(screen.getByText('execution.started')).toBeInTheDocument();
    });

    // Click the delivery text/cell
    fireEvent.click(screen.getByText('execution.started'));

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Delivery details' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Redeliver/i })).toBeInTheDocument();
    });

    const redeliverBtn = screen.getByRole('button', { name: /Redeliver/i });
    await userEvent.click(redeliverBtn);

    await waitFor(() => {
      expect(redeliverCalled).toBe(true);
      expect(
        screen.getByText(/Redelivery queued for event execution.started/i),
      ).toBeInTheDocument();
    });
  });

  it('handles error state with retry', async () => {
    let callCount = 0;
    server.use(
      ...baseHandlers(true).filter((h) => !String(h.info.path).includes('/webhooks')),
      http.get('*/v1/projects/:p/webhooks', () => {
        callCount++;
        if (callCount === 1) {
          return new HttpResponse(null, { status: 500 });
        }
        return HttpResponse.json({ items: [sampleWebhook1], next_cursor: null });
      }),
      http.get('*/v1/projects/:p/webhooks/:id/deliveries', () =>
        HttpResponse.json({ items: [], next_cursor: null }),
      ),
    );

    renderWebhooksPage();

    await waitFor(() => {
      expect(screen.getByText('Could not load webhooks')).toBeInTheDocument();
    });

    const retryBtn = screen.getByRole('button', { name: /retry/i });
    await userEvent.click(retryBtn);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Slack Alerts' })).toBeInTheDocument();
    });
  });
});

describe('WebhooksPage create panel', () => {
  it('creates from the right panel with picked events and shows the secret once', async () => {
    let created = null as { events?: string[] } | null;
    server.use(
      ...baseHandlers(true),
      http.get('*/v1/projects/:p/runbooks', () =>
        HttpResponse.json({
          items: [
            {
              runbook_id: 'rb_1',
              slug: 'post-deploy',
              origin: 'ui',
              archived: false,
              title: 'Post-deploy',
              latest_version: 1,
            },
          ],
          next_cursor: null,
        }),
      ),
      http.post('*/v1/projects/:p/webhooks', async ({ request }) => {
        created = (await request.json()) as { events?: string[] };
        return HttpResponse.json(
          { ...sampleWebhook1, id: 'whk_new', secret: 'whsec_once' },
          { status: 201 },
        );
      }),
    );
    renderWebhooksPage();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /Add webhook/i }));
    // Nothing is selected by default, and creation requires a pick.
    expect(screen.getByText(/0 of \d+ events selected/)).toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Name$/i), 'Ops channel');
    await user.type(screen.getByLabelText(/Endpoint URL/i), 'https://example.com/hook');
    await user.click(screen.getByRole('button', { name: 'Create webhook' }));
    expect(await screen.findByText(/Pick at least one event/)).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: /Run started/ }));
    await user.click(screen.getByRole('button', { name: 'Create webhook' }));
    expect(await screen.findByDisplayValue('whsec_once')).toBeInTheDocument();
    expect(created?.events).toEqual(['execution.started']);
  });
});

it('prepares a function target with a failed status filter and opt-in source reads', async () => {
  const user = userEvent.setup();
  const body: unknown[] = [];
  const version = { function_id: 'func_page_oncall', version: 2, digest: 'b'.repeat(64) };
  const contract = { inputs: { event: { type: 'object' } }, outputs: {}, connections: ['pager'] };
  const target = {
    kind: 'function',
    id: 'whk_111111111111',
    name: 'page-oncall',
    function_name: 'page-oncall',
    version,
    contract,
    execution: {
      group_id: 'native',
      environment: { release: '3.12.16' },
      connections: { pager: { privilege: 'write' } },
    },
    binding_rules: {
      pager: {
        hosts: ['events.pagerduty.com'],
        auth_placement: { kind: 'json_body', pointer: '/routing_key' },
      },
    },
    events: ['execution.completed'],
    statuses: ['failed'],
    runbooks: [],
    tags: [],
    read_source_execution: true,
  };
  server.use(
    ...baseHandlers(),
    http.get('*/v1/meta', () =>
      HttpResponse.json({
        capabilities: { function_webhook_targets: true, webhook_status_filters: true },
      }),
    ),
    http.get('*/v1/projects/:p/webhook-targets', () => HttpResponse.json({ items: [] })),
    http.get('*/v1/projects/:p/functions', () =>
      HttpResponse.json({ items: [{ entry: { name: 'page-oncall', version, contract } }] }),
    ),
    http.get('*/v1/orgs/:org/runner', () => HttpResponse.json({ runners: [] })),
    http.get('*/v1/projects/:p/functions/:name/versions/2', () =>
      HttpResponse.json({ source: 'print("example")' }),
    ),
    http.post('*/v1/projects/:p/webhook-targets/function-review', async ({ request }) => {
      body.push(await request.json());
      return HttpResponse.json({ id: 'whrev_1', operation: 'create', target });
    }),
  );
  renderWebhooksPage();
  expect(await screen.findByRole('button', { name: 'URL targets', pressed: true })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Function targets', pressed: false }));
  expect(screen.getByRole('button', { name: 'Function targets', pressed: true })).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Add function webhook' }));
  await screen.findByRole('option', { name: 'page-oncall · Version 2' });
  await user.selectOptions(screen.getByLabelText('Project function'), 'page-oncall');
  await user.click(screen.getByLabelText('Failed'));
  await user.click(screen.getByLabelText('Read source execution details'));
  await user.click(screen.getByRole('button', { name: 'Review target' }));
  expect(
    await screen.findByRole('heading', { name: 'Review function webhook' }),
  ).toBeInTheDocument();
  expect(screen.getByText(/JSON body field \/routing_key/)).toBeInTheDocument();
  expect(body).toEqual([
    expect.objectContaining({
      function_name: 'page-oncall',
      events: ['execution.completed'],
      statuses: ['failed'],
      read_source_execution: true,
    }),
  ]);
});

it.each(['redeliver', 'update'] as const)(
  'shows the exact %s authority before confirmation',
  async (operation) => {
    const target = {
      kind: 'function',
      id: 'whk_a',
      name: 'Page on-call',
      function_name: 'pager',
      version: { version: 2, digest: 'proposed-function-digest' },
      execution: {
        group_id: 'native',
        environment: {
          environment_id: 'python',
          environment_version: 2,
          profile: 'python@3.12',
          release: '3.12.16',
          image_digest: 'sha256:proposed-image',
        },
        connections: { pager: { privilege: 'write' } },
      },
      binding_rules: {
        pager: {
          hosts: ['events.pagerduty.com'],
          request_policy: {
            routes: [
              {
                id: 'send',
                method: 'POST',
                path: '/v2/enqueue',
                effect: 'write',
                body: { routing_key: { $credential: true } },
              },
            ],
          },
          auth_placement: {
            kind: 'json_body',
            pointer: '/routing_key',
            response_fields: { '/status': { type: 'string' } },
          },
        },
      },
      read_source_execution: true,
      enabled: true,
      events: ['execution.completed'],
      statuses: ['failed'],
      runbooks: ['rb_proposed'],
      tags: ['new-tag'],
    };
    const previous = {
      ...target,
      enabled: false,
      statuses: ['cancelled'],
      tags: ['old-tag'],
      version: { version: 1, digest: 'previous-function-digest' },
      execution: {
        ...target.execution,
        environment: { ...target.execution.environment, image_digest: 'sha256:previous-image' },
      },
    };
    const decisions: unknown[] = [];
    server.use(
      ...baseHandlers(),
      http.get('*/v1/projects/:p/webhook-targets', () => HttpResponse.json({ items: [] })),
      http.get('*/v1/projects/:p/functions/:name/versions/:version', () =>
        HttpResponse.json({ source: 'print("example")' }),
      ),
      http.post('*/v1/projects/:p/webhook-targets/function-review/confirm', async ({ request }) => {
        decisions.push(await request.json());
        return HttpResponse.json({ id: 'whd_new' });
      }),
      http.get('*/v1/projects/:p/webhook-targets/function-review/:review', () =>
        HttpResponse.json({
          id: 'whrev_test',
          operation,
          target,
          previous,
          redelivery:
            operation === 'redeliver'
              ? {
                  delivery_id: 'whd_original',
                  event_id: 'evt_original',
                  event_type: 'execution.completed',
                  status: 'failed',
                  execution_id: 'exe_original',
                }
              : null,
        }),
      ),
    );
    tokenStore.set('trb_pat_test');
    render(
      <QueryClientProvider client={new QueryClient()}>
        <OrgProvider>
          <FunctionWebhooks p={PRJ} project="prod" runbooks={[]} reviewId="whrev_test" />
        </OrgProvider>
      </QueryClientProvider>,
    );
    if (operation === 'redeliver') {
      expect(await screen.findByRole('button', { name: 'Send again' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Confirm review' })).toBeNull();
      expect(screen.getByText('whd_original')).toBeVisible();
      expect(screen.getByText('evt_original')).toBeVisible();
      expect(screen.getByRole('link', { name: 'exe_original' })).toHaveAttribute(
        'href',
        '/x/exe_original',
      );
    } else {
      expect(await screen.findByRole('table', { name: 'Configuration changes' })).toBeVisible();
      expect(screen.getByText('sha256:previous-image')).toBeVisible();
      expect(screen.getByText('sha256:proposed-image')).toBeVisible();
      for (const text of ['old-tag', 'new-tag'])
        expect(screen.getByText(text)).toHaveClass('font-medium');
      expect(screen.getByText('old-tag')).toBeVisible();
      expect(screen.getByText('new-tag')).toBeVisible();
    }
    expect(screen.getByText('POST /v2/enqueue · write')).toBeVisible();
    expect(screen.getByText(/<credential placeholder>/)).toBeVisible();
    expect(screen.getByText('Reviewed response fields')).toBeVisible();
    expect(screen.getByText('Source execution details enabled')).toBeVisible();
    if (operation === 'redeliver') {
      await userEvent.click(screen.getByRole('button', { name: 'Send again' }));
      await waitFor(() =>
        expect(decisions).toEqual([{ review_id: 'whrev_test', operation: 'redeliver' }]),
      );
    }
  },
);

describe('Page on failed runs', () => {
  function setup(
    options: { existing?: string; missing?: string; failOnce?: boolean; admin?: boolean } = {},
  ) {
    const { existing, missing, admin = true } = options;
    const name = 'run_failed_page';
    let source = existing;
    let installed = false;
    const saves: unknown[] = [];
    const preparations: unknown[] = [];
    const confirmations: unknown[] = [];
    const keys: (string | null)[] = [];
    const deletes: string[] = [];
    const entry = { name, version: { function_id: 'fun', version: 2, digest: 'b'.repeat(64) } };
    const target = {
      kind: 'function',
      id: 'whk_page',
      revision: 3,
      enabled: true,
      name: 'Test paging',
      function_name: name,
      version: entry.version,
      events: ['execution.completed'],
      statuses: ['failed'],
      runbooks: ['rb_1'],
      tags: ['prod'],
      read_source_execution: false,
      execution: {
        group_id: 'native',
        environment: { release: '3.12' },
        connections: { pager: { privilege: 'write' } },
      },
      binding_rules: { pager: pagerDutyConnection().config },
    };
    server.use(
      http.get('*/v1/meta', () =>
        HttpResponse.json({
          capabilities: {
            functions: true,
            function_webhook_targets: true,
            webhook_status_filters: true,
          },
        }),
      ),
      http.get('*/v1/me', () =>
        HttpResponse.json({
          user: { id: 'usr_1' },
          org: { id: 'org_1', role: admin ? 'admin' : 'member' },
          credential: {
            scopes: admin
              ? [
                  'project:admin',
                  'webhooks:manage',
                  'runbooks:read',
                  'runbooks:write',
                  'runbooks:publish',
                  'runner:read',
                ]
              : ['runbooks:read'],
          },
        }),
      ),
      http.get('*/v1/projects/:p/runbooks', () =>
        HttpResponse.json({ items: [{ runbook_id: 'rb_1', slug: 'nightly' }] }),
      ),
      http.get('*/v1/projects/:p/function-policy', () =>
        HttpResponse.json({ enabled: missing !== 'functions', group_id: 'native' }),
      ),
      http.get('*/v1/orgs/:org/runner', () =>
        HttpResponse.json({
          status: 'online',
          install_id: 'install',
          groups: [{ id: 'native', kind: 'native', all_projects: true }],
          runners:
            missing === 'runner'
              ? []
              : [
                  {
                    group_id: 'native',
                    kind: 'native',
                    status: 'ready',
                    capacity: 1,
                    last_heartbeat_at: Date.now(),
                    functions: {
                      protocol_version: 1,
                      invocation_protocol_version: 1,
                      environments: [],
                    },
                  },
                ],
        }),
      ),
      http.get('*/proxy/runner/v1/credentials', () =>
        HttpResponse.json({
          items: [
            'bad"]\nprint(1)',
            ...(missing === 'connection' ? [] : ['pagerduty-events', 'pager']),
          ].map((n) => ({
            ...pagerDutyConnection(),
            name: n,
            id: n,
            status: 'active',
            delivery: ['proxy'],
            storage: 'runbook',
            groups: ['native'],
            sharing: { projects: [PRJ] },
          })),
        }),
      ),
      http.get('*/v1/projects/:p/functions/:name', () =>
        source
          ? HttpResponse.json({ entry, source }, { headers: { etag: '"current"' } })
          : HttpResponse.json({ code: 'resource.not_found' }, { status: 404 }),
      ),
      http.get('*/v1/projects/:p/functions/:name/versions/2', () =>
        HttpResponse.json({ entry, source }),
      ),
      http.post('*/v1/projects/:p/functions', async ({ request }) => {
        const body = (await request.json()) as { source: string };
        saves.push({ ...body, etag: request.headers.get('If-Match') });
        source = body.source;
        return HttpResponse.json({ entry }, { status: 201 });
      }),
      http.get('*/v1/projects/:p/webhook-targets', () =>
        HttpResponse.json({ items: installed ? [target] : [] }),
      ),
      http.post('*/v1/projects/:p/webhook-targets/function-review', async ({ request }) => {
        preparations.push(await request.json());
        if (options.failOnce && preparations.length === 1)
          return HttpResponse.json({ code: 'function.binding_changed' }, { status: 409 });
        return HttpResponse.json({ id: 'review_1', operation: 'create', target });
      }),
      http.post('*/v1/projects/:p/webhook-targets/function-review/confirm', async ({ request }) => {
        confirmations.push(await request.json());
        keys.push(request.headers.get('Idempotency-Key'));
        installed = true;
        if (options.failOnce && confirmations.length === 1)
          return HttpResponse.json({ code: 'service.unavailable' }, { status: 503 });
        return HttpResponse.json(target);
      }),
      http.get('*/v1/projects/:p/webhook-targets/:id/deliveries', () =>
        HttpResponse.json({ items: [] }),
      ),
      http.delete('*/v1/projects/:p/webhook-targets/:id', ({ request }) => {
        deletes.push(request.headers.get('If-Match') ?? '');
        installed = false;
        return new HttpResponse(null, { status: 204 });
      }),
      ...baseHandlers(admin),
    );
    renderWebhooksPage(true);
    return { saves, preparations, confirmations, deletes, keys };
  }

  it('reviews exact source and filters, resumes after saving and removes only the webhook', async () => {
    const user = userEvent.setup();
    const { saves, preparations, confirmations, deletes, keys } = setup({ failOnce: true });
    await user.click(await screen.findByRole('button', { name: 'Set up paging' }));
    await user.selectOptions(await screen.findByLabelText('PagerDuty connection'), 'pager');
    await user.selectOptions(screen.getByLabelText('Severity'), 'critical');
    await user.click(screen.getByLabelText('nightly'));
    await user.type(screen.getByLabelText('Runbook tags'), 'prod');
    await user.click(screen.getByRole('button', { name: 'Review setup' }));
    const code = await screen.findByLabelText('Proposed function source');
    expect(code.textContent).toContain('severity = "critical"');
    expect(code.textContent).toContain('operation, "pager", "POST"');
    expect(code.textContent).not.toContain('prod');
    expect(saves).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Save and review webhook' }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: 'Retry setup' }));
    const confirm = await screen.findByRole('button', { name: 'Confirm review' });
    expect(screen.getByText('Runbooks · nightly')).toBeVisible();
    expect(screen.getByText('Tags · prod')).toBeVisible();
    expect(saves).toEqual([
      {
        name: 'run_failed_page',
        path: 'functions/run_failed_page.py',
        source: code.textContent,
        etag: null,
      },
    ]);
    expect(preparations).toHaveLength(2);
    expect(preparations[1]).toMatchObject({
      function_name: 'run_failed_page',
      version: 2,
      events: ['execution.completed'],
      statuses: ['failed'],
      read_source_execution: false,
      runbooks: ['rb_1'],
      tags: ['prod'],
      enabled: true,
    });
    expect(confirmations).toEqual([]);
    await user.click(confirm);
    await screen.findByRole('alert');
    await user.click(confirm);
    const turnOff = await screen.findByRole('button', { name: 'Turn off paging' });
    expect(screen.queryByText('No webhooks configured')).toBeNull();
    await user.click(turnOff);
    expect(screen.getByText(/stays in the library/)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Remove webhook' }));
    await screen.findByRole('button', { name: 'Set up paging' });
    expect(keys).toEqual(['review_1', 'review_1']);
    expect(confirmations).toEqual(Array(2).fill({ review_id: 'review_1', operation: 'create' }));
    expect(preparations).toHaveLength(2);
    expect(deletes).toEqual(['"webhook-3"']);
    expect(saves).toHaveLength(1);
  });

  it.each([true, false])(
    'reuses identical source and requires confirmation of differences, identical=%s',
    async (identical) => {
      const { saves } = setup({ existing: identical ? failedSource : 'print("old")' });
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Set up paging' }));
      await user.click(await screen.findByRole('button', { name: 'Review setup' }));
      if (!identical) {
        expect(await screen.findByText('print("old")')).toBeVisible();
        expect(saves).toHaveLength(0);
        await user.click(
          screen.getByRole('button', { name: 'Confirm new version and review webhook' }),
        );
      } else await user.click(await screen.findByRole('button', { name: 'Review webhook' }));
      await screen.findByRole('button', { name: 'Confirm review' });
      expect(saves).toEqual(identical ? [] : [expect.objectContaining({ etag: '"current"' })]);
    },
  );

  it.each([
    ['functions', /Enable Functions/],
    ['runner', /native runner/],
    ['connection', /Add a PagerDuty connection/],
  ] as const)('links to the missing %s prerequisite', async (missing, label) => {
    setup({ missing });
    expect(await screen.findByRole('link', { name: label })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Set up paging' })).toBeNull();
  });
  it('keeps setup controls out of the non-admin view', async () => {
    setup({ admin: false });
    await screen.findByText(/read-only access to webhooks/);
    expect(screen.queryByRole('button', { name: 'Set up paging' })).toBeNull();
  });
});
