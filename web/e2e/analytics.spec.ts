import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, Request } from '@playwright/test';
import { apiGet, asPersonOk, mintToken, startRun, waitFor } from './support/cli.ts';
import { browserTokenFile, expect, signInWithFile, test } from './support/fixtures.ts';
import type { E2EState } from './support/state.ts';

const analytics = '/settings/organization?tab=analytics';

function trackAnalytics(page: Page) {
  const requests: URL[] = [];
  const pending = new Set<Request>();
  const failures: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (!/^\/v1\/orgs\/[^/]+\/analytics\//.test(url.pathname)) return;
    requests.push(url);
    pending.add(request);
  });
  page.on('response', (response) => {
    if (pending.has(response.request()) && !response.ok())
      failures.push(response.status() + ' ' + response.url());
  });
  page.on('requestfailed', (request) => {
    if (pending.delete(request)) failures.push(request.failure()?.errorText + ' ' + request.url());
  });
  page.on('requestfinished', (request) => pending.delete(request));
  return { requests, pending, failures };
}

// A fresh stack has no runs. A set step finishes without a runner or a human,
// and this runbook has no effect on the concurrency limit of post-deploy.
async function seedRun(stack: E2EState, token: string, file: string) {
  const slug = 'web-analytics';
  writeFileSync(
    file,
    `apiVersion: therunbook.app/v1
kind: Runbook
metadata: {id: ${slug}, title: Web analytics}
spec:
  vars: {result: initial}
  steps:
    - id: record
      set: {vars: {result: done}}
`,
  );
  await asPersonOk(
    stack,
    stack.editor,
    ['push', file, '--project', stack.project, '--draft'],
    'editor',
  );
  await asPersonOk(stack, stack.editor, ['publish', slug, '--project', stack.project], 'editor');
  const from = new Date().toISOString().slice(0, 10);
  await startRun(stack, 'alice', {}, slug);

  const me = await apiGet(stack, token, '/v1/me');
  expect(me.ok).toBe(true);
  const { org } = (await me.json()) as { org: { id: string; role: string } };
  expect(org.role).toBe('owner');
  const today = new Date().toISOString().slice(0, 10);
  const path = `/v1/orgs/${org.id}/analytics/breakdown?from=${from}&to=${today}&by=runbook`;
  await waitFor(async () => {
    const result = await apiGet(stack, token, path);
    expect(result.status).toBe(200);
    const { items } = (await result.json()) as { items: { label: string; runs: number }[] };
    return items.some((item) => item.label === 'Web analytics' && item.runs > 0);
  }, 'the run to appear in analytics');
}

test('an owner can open all four analytics views without failed reports', async ({
  page,
  stack,
}, info) => {
  const token = join(stack.tokensDir, `analytics-owner-${process.pid}.token`);
  await mintToken(stack, 'owner', token, {
    seed: 'pat',
    organizationWide: true,
    name: 'analytics-owner',
    scopes: ['runbooks:read', 'executions:read', 'executions:start', 'executions:act'],
  });
  await seedRun(stack, token, info.outputPath('web-analytics.yaml'));
  const { requests, pending, failures } = trackAnalytics(page);
  await signInWithFile(page, token);
  await expect(page).not.toHaveURL(/\/sign-in/);
  // The bootstrap owner has no name yet, so the welcome dialog covers the page.
  await page.getByRole('button', { name: 'Later' }).click();
  await page.goto(analytics);
  await expect(page.getByRole('tab', { name: 'Analytics', exact: true })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.getByRole('heading', { name: 'Runs by outcome' })).toBeVisible();
  await page.getByRole('tab', { name: 'Runbooks', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Runs by runbook' })).toContainText('Web analytics');
  await page.getByRole('tab', { name: 'Costs', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^(No )?cost by runner$/i })).toBeVisible();
  await expect(page.getByText('Loading analytics…')).toHaveCount(0);
  await page.getByRole('tab', { name: 'Reliability', exact: true }).click();
  await expect(page.getByRole('heading', { name: /^(No )?step failures$/i })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: /^(No )?longest approval waits$/i }),
  ).toBeVisible();
  await expect.poll(() => pending.size).toBe(0);
  expect(failures).toEqual([]);
  expect(requests.map((url) => url.pathname.split('/').at(-1))).toEqual(
    expect.arrayContaining(['summary', 'series', 'breakdown']),
  );
  expect(requests.some((url) => url.searchParams.get('split') === 'runner_group')).toBe(true);
});

test('a member opening an analytics link gets no tab and sends no analytics request', async ({
  page,
  stack,
}) => {
  const { requests } = trackAnalytics(page);
  await signInWithFile(page, browserTokenFile(stack, 'alice'));
  await expect(page).not.toHaveURL(/\/sign-in/);
  await page.goto(analytics);
  await expect(page.getByRole('heading', { name: 'Ask an organization admin' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Analytics', exact: true })).toHaveCount(0);
  expect(requests).toHaveLength(0);
});
