import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { http, HttpResponse } from 'msw';
import { sessionStore } from '../../api/token-store';
import { server } from '../../test/msw/server';
import { fixtureMe, fixtureStatus } from '../../../e2e/runner/fixtures';
import ApprovalCard from './ApprovalCard';
import type { Approval } from './types';

const proposal = {
  kind: 'approval' as const,
  id: 'a',
  execution_id: 'e',
  project_id: 'p',
  href: '/tasks',
};
const vote = {
  step_run_id: 'a',
  title: 'Check rollout',
  approval: {
    step_run_id: 'a',
    status: 'waiting',
    prompt: 'Proceed to production?',
    options: [{ title: 'Proceed', id: 'yes' }],
    eligible_recipients: [{ kind: 'user', reference: fixtureMe.user.id }],
    quorum: 1,
    escalation_recipients: [],
    decisions: [],
  },
};
function mount(approval: Approval['approval']) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ApprovalCard card={{ ...proposal, approval }} />
    </QueryClientProvider>,
  );
  expect(screen.getByRole('link', { name: 'Open full page' })).toHaveAttribute(
    'href',
    location.origin + '/tasks',
  );
  return userEvent.setup();
}
beforeEach(() => {
  sessionStore.setCookieSession();
  server.use(
    http.get('*/v1/me', () =>
      HttpResponse.json({
        ...fixtureMe,
        credential: {
          ...fixtureMe.credential,
          scopes: ['executions:act', 'runbooks:publish', 'runner:admin', 'runner:read'],
        },
      }),
    ),
    ...['orgs/:org/users', 'orgs/:org/teams', 'projects/p/members'].map((s) =>
      http.get('*/v1/' + s, () => HttpResponse.json({ items: [] })),
    ),
    http.get('*/v1/orgs/:org/runner', () => HttpResponse.json(fixtureStatus)),
    http.get('*/v1/executions/e/report', () =>
      HttpResponse.json({ header: { title: 'Deploy', status: 'waiting' }, sections: [vote] }),
    ),
  );
});
afterEach(() => sessionStore.clearCookieSession());
it('sends a confirmed human vote with the comment through step decisions', async () => {
  const post = vi.fn();
  server.use(
    http.post('*/v1/step-runs/a/decisions', async ({ request }) => {
      post(await request.json());
      return HttpResponse.json({});
    }),
  );
  const user = mount('step');
  await user.type(await screen.findByLabelText(/Decision comment/), 'Looks good');
  await user.click(screen.getByText('Proceed'));
  expect(post).not.toHaveBeenCalled();
  await user.click(
    within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Proceed' }),
  );
  await waitFor(() =>
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ actor: { kind: 'human' }, option: 'yes', comment: 'Looks good' }),
    ),
  );
});
it('names the eligible reviewers and defers when evidence is missing from the card', async () => {
  server.use(
    http.get('*/v1/executions/e/report', () =>
      HttpResponse.json({
        header: { title: 'Deploy', status: 'waiting' },
        sections: [
          { step_run_id: 'other', completed_at_ms: 1, outputs: {}, evidence: ['artifact'] },
          vote,
        ],
      }),
    ),
  );
  mount('step');
  expect(await screen.findByText(/Eligible: Alex Rivera/)).toBeVisible();
  expect(screen.getByText('Proceed')).toBeDisabled();
  expect(screen.getByText(/Review the full run/)).toBeVisible();
});
it('uses the live publication digest and the existing publish endpoint', async () => {
  const approve = vi.fn();
  server.use(
    http.get('*/v1/projects/p/publish-proposals/a', () =>
      HttpResponse.json({
        proposal_id: 'a',
        runbook_slug: 'checkout',
        draft_revision: 3,
        status: 'open',
        proposer: {},
        review_digest: 'exact',
        review: { before_source: 'old', after_source: 'new', functions: [] },
      }),
    ),
    http.post('*/v1/projects/p/publish-proposals/a/approve', async ({ request }) => {
      approve(await request.json());
      return HttpResponse.json({});
    }),
  );
  const user = mount('publish');
  expect(await screen.findByText(/Draft revision 3/)).toBeVisible();
  await user.click(await screen.findByText('Approve and publish'));
  await waitFor(() => expect(approve).toHaveBeenCalledWith({ review_digest: 'exact' }));
});
it('requires a reason for Git rejection and submits it with the ETag', async () => {
  const decide = vi.fn();
  server.use(
    http.get('*/v1/projects/p/git/reviews/a', () =>
      HttpResponse.json(
        {
          review: {
            state: 'pending',
            item_count: 1,
            position: { branch: 'main', commit_sha: '123' },
            submitted_by: { kind: 'user', id: fixtureMe.user.id },
          },
          items: [{ slug: 'one', item_id: '1', action: 'create', warnings: [] }],
          can_decide: true,
          blockers: [],
        },
        { headers: { ETag: '"batch"' } },
      ),
    ),
    http.post('*/v1/projects/p/git/reviews/a/decision', async ({ request }) => {
      decide(await request.json(), request.headers.get('if-match'));
      return HttpResponse.json({});
    }),
  );
  const user = mount('git');
  const reject = await screen.findByText('Reject batch');
  expect(reject).toBeDisabled();
  await user.type(screen.getByLabelText('Reason for rejection'), 'Missing tests');
  await user.click(reject);
  await waitFor(() =>
    expect(decide).toHaveBeenCalledWith({ decision: 'reject', reason: 'Missing tests' }, '"batch"'),
  );
});
it('reviews a runner proposal with the current diff and digest', async () => {
  const approve = vi.fn();
  const path = '*/v1/runners/:ri/proxy/runner/v1/proposals';
  server.use(
    http.get(path, () =>
      HttpResponse.json({
        items: [
          {
            id: 'a',
            status: 'open',
            target_id: 'group_sample',
            kind: 'group.projects',
            diff: { all: true },
            review_digest: 'digest',
          },
        ],
      }),
    ),
    http.post(path + '/a/approve', async ({ request }) => {
      approve(await request.json());
      return HttpResponse.json({});
    }),
  );
  const user = mount('runner');
  expect(await screen.findByText('Change group project access')).toBeVisible();
  expect(screen.getByLabelText('Configuration diff')).toHaveTextContent('all: true');
  await user.click(screen.getByRole('button', { name: 'Approve' }));
  await waitFor(() => expect(approve).toHaveBeenCalledWith({ review_digest: 'digest' }));
});
