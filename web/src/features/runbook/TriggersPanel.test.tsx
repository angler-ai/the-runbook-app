import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { expectNoAxeViolations } from '../../test/axe';
import { server } from '../../test/msw/server';
import { TriggersPanel } from './TriggersPanel';
import type { RunbookTriggersView } from './triggers';

const TRIGGERS: RunbookTriggersView = {
  schedule: [
    {
      id: 'nightly',
      cron: '0 2 * * *',
      timezone: 'America/Los_Angeles',
      catchUp: '1h',
      inputNames: ['service'],
    },
  ],
  webhook: [
    {
      id: 'on_deploy',
      hasPayloadSchema: true,
      conditional: true,
      deduped: true,
      inputNames: ['service'],
    },
  ],
};

describe('TriggersPanel', () => {
  it('shows schedules and the webhook POST URL, and copies it', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <TriggersPanel
        triggers={TRIGGERS}
        projectRef="prod"
        runbookSlug="deploy-check"
        publishedVersion={3}
        origin="https://runs.example.test/"
      />,
    );

    expect(screen.getByRole('heading', { name: 'Triggers' })).toBeInTheDocument();
    expect(screen.getByText('nightly')).toBeInTheDocument();
    expect(screen.getByText('0 2 * * *')).toBeInTheDocument();
    expect(screen.getByText(/America\/Los_Angeles/)).toBeInTheDocument();
    expect(screen.getByText(/catch up within 1h/i)).toBeInTheDocument();
    expect(screen.getByText(/published v3/i)).toBeInTheDocument();

    const url =
      'https://runs.example.test/v1/projects/prod/runbooks/deploy-check/triggers/on_deploy';
    expect(screen.getByText(`POST ${url}`)).toBeInTheDocument();
    expect(screen.getByText(/authorization: bearer/i)).toBeInTheDocument();
    expect(screen.getByText(/Runbook-Signature/)).toBeInTheDocument();
    // Read-only viewers see no secret controls.
    expect(screen.queryByRole('button', { name: /signing secret/i })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Copy on_deploy webhook URL' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Copy on_deploy webhook URL' })).toHaveTextContent(
        /copied/i,
      ),
    );
    await expect(navigator.clipboard.readText()).resolves.toBe(url);
    await expectNoAxeViolations(container);
  });

  it('says draft triggers are inactive until published', () => {
    render(
      <TriggersPanel
        triggers={TRIGGERS}
        projectRef="prod"
        runbookSlug="deploy-check"
        publishedVersion={null}
        origin="https://runs.example.test"
      />,
    );
    expect(screen.getByText(/in the draft/i)).toBeInTheDocument();
    expect(screen.getByText(/publish this runbook to activate/i)).toBeInTheDocument();
  });

  it('renders nothing when a runbook has no triggers', () => {
    const { container } = render(
      <TriggersPanel
        triggers={{ schedule: [], webhook: [] }}
        projectRef="prod"
        runbookSlug="deploy-check"
        publishedVersion={3}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('starts as a one-line summary that opens to the details', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <TriggersPanel
        triggers={TRIGGERS}
        projectRef="prod"
        runbookSlug="deploy-check"
        publishedVersion={3}
        origin="https://runs.example.test/"
      />,
    );
    const details = container.querySelector('details');
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    const summary = container.querySelector('summary') as HTMLElement;
    expect(summary).toHaveTextContent('1 schedule · 1 webhook · nightly, on_deploy');
    expect(summary).toHaveTextContent('Active from published v3');
    await user.click(summary);
    expect(details?.open).toBe(true);
  });

  it('lets a manager issue a signing secret once and refuse URL tokens', async () => {
    const base = '*/v1/projects/prj_1/runbooks/rb_1/triggers';
    let signed = false;
    const issued: (string | null)[] = [];
    const policies: unknown[] = [];
    server.use(
      http.get(base, () =>
        HttpResponse.json({
          runbook_id: 'rb_1',
          version: 3,
          items: [
            {
              id: 'on_deploy',
              path: '/v1/projects/prj_1/runbooks/rb_1/triggers/on_deploy',
              signing: signed
                ? {
                    rotated_at_ms: 1,
                    rotated_by: 'human:usr_1',
                    previous_secret_expires_at_ms: null,
                  }
                : null,
            },
          ],
        }),
      ),
      http.post(`${base}/on_deploy/signing-secret`, ({ request }) => {
        issued.push(request.headers.get('Idempotency-Key'));
        signed = true;
        return HttpResponse.json(
          {
            secret: 'whsec_shown_once',
            trigger: { id: 'on_deploy', path: '/x', signing: null },
          },
          { status: 201 },
        );
      }),
      http.get('*/v1/projects/prj_1/trigger-policy', () =>
        HttpResponse.json({ url_tokens: true, url_token_used_at_ms: 1_700_000_000_000 }),
      ),
      http.put('*/v1/projects/prj_1/trigger-policy', async ({ request }) => {
        const body = (await request.json()) as { url_tokens: boolean };
        policies.push(body);
        return HttpResponse.json({ url_tokens: body.url_tokens, url_token_used_at_ms: null });
      }),
    );
    const user = userEvent.setup();
    const { container } = render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <TriggersPanel
          triggers={TRIGGERS}
          projectRef="prod"
          runbookSlug="deploy-check"
          publishedVersion={3}
          origin="https://runs.example.test"
          manage={{ projectId: 'prj_1', runbookId: 'rb_1' }}
        />
      </QueryClientProvider>,
    );
    // Signed calls name the project by ID.
    expect(
      screen.getByText(
        'POST https://runs.example.test/v1/projects/prj_1/runbooks/deploy-check/triggers/on_deploy',
      ),
    ).toBeInTheDocument();
    const warning = await screen.findByRole('status');
    expect(warning).toHaveTextContent(/accept a token in the URL/);
    expect(warning).toHaveTextContent(/last accepted one/);

    await user.click(
      await screen.findByRole('button', { name: 'Create on_deploy signing secret' }),
    );
    expect(await screen.findByLabelText('on_deploy signing secret')).toHaveTextContent(
      'whsec_shown_once',
    );
    expect(issued).toHaveLength(1);
    expect(issued[0]).toBeTruthy();
    expect(
      await screen.findByRole('button', { name: 'Rotate on_deploy signing secret' }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Refuse URL tokens' }));
    await waitFor(() => expect(policies).toEqual([{ url_tokens: false }]));
    expect(await screen.findByText('Tokens in trigger URLs: refused')).toBeInTheDocument();
    expect(screen.queryByRole('status')).toBeNull();
    expect(within(container).getByRole('button', { name: 'Accept URL tokens' })).toBeEnabled();
    await expectNoAxeViolations(container);
  });
});
