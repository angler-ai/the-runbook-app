import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type { components } from '../../src/api/schema.d.ts';
import * as fixture from './fixtures.ts';

type Subject = components['schemas']['SummarySubject'];
// Set SUMMARY_SCREENSHOTS to a directory to save each page in every project.
const shots = process.env.SUMMARY_SCREENSHOTS;
const now = Date.now();
const HOUR = 3_600_000;
const home = `/p/${fixture.project.slug}`;
const support = { id: 'project_support', slug: 'support', title: 'Support', org_id: fixture.org };
const runbook = {
  runbook_id: 'rb_smoke',
  project_id: fixture.project.id,
  slug: 'post-deploy',
  title: 'Post-deploy checks',
  description: 'Checks a release after it ships and asks for approval to finish.',
  tags: ['production'],
  origin: 'ui',
  archived: false,
  draft_ahead: false,
  latest_version: 3,
  active_runs: 0,
};
const source = `apiVersion: therunbook.app/v1
kind: Runbook
metadata: { id: post-deploy, title: Post-deploy checks }
spec:
  steps:
    - id: verify
      title: Verify service health
      actor: human
      instructions: Confirm the public endpoint is healthy.
    - id: check
      title: Check error rate
      actor: human
      instructions: Confirm that errors have not increased.
`;
const run = (n: number, status: string) => ({
  id: 'exe_' + n,
  title: 'Post-deploy checks',
  project_id: fixture.project.id,
  runbook_id: runbook.runbook_id,
  runbook_slug: runbook.slug,
  runbook_version: 3,
  schema_revision: 1,
  phase: 'ordinary',
  status,
  tags: [],
  amended: false,
  amendments: [],
  stale_step_ids: [],
  created_at_ms: now - n * HOUR,
  started_at_ms: now - n * HOUR,
  completed_at_ms: now - n * HOUR + 90_000,
  progress: { total: 2, done: status === 'failed' ? 1 : 2 },
  fields: {},
  inputs: { release: 'v2.4.1' },
  created_by: `human:${fixture.fixtureUser.id}`,
});
const runs = [run(1, 'failed'), run(5, 'succeeded'), run(26, 'succeeded')];
const steps = ['Verify service health', 'Check error rate'].map((title, index) => ({
  id: 'step_' + index,
  step_run_id: 'step_' + index,
  path: ['verify', 'check'][index],
  title,
  status: index ? 'failed' : 'succeeded',
  summary: index ? 'Errors rose to 4.2% after the release.' : 'The endpoint is healthy.',
  kind: 'task',
  actor_kind: 'human',
  task_actor: 'human',
  attempt: 1,
  schema_revision: 1,
  outputs: {},
  evidence: [],
  memory_read: [],
  logs: { href: '', next_cursor: null },
  checklist: [],
  eligible_recipients: [],
  amendments: [],
  amended: false,
  stale: false,
  satisfied: !index,
  exhausted: false,
}));
const texts: Record<Subject['kind'], string> = {
  run: '**Failed at Check error rate.** Service health passed, then errors rose to 4.2% after release `v2.4.1`.\n\n- Nothing is waiting on a person.\n- Next: roll back or fix the release, then rerun these checks.',
  runbook:
    'Checks a release after it ships. A person starts it with a release name.\n\n1. Verify service health\n2. Check error rate\n\nThe last run failed at **Check error rate**. The two before it passed.',
  project:
    '**One run needs attention.** Post-deploy checks [failed an hour ago](/x/exe_1) because errors rose to 4.2%.\n\nTwo earlier runs passed. No approvals are waiting.',
  home: '**Nothing is waiting for you.** Across 2 projects, one run failed in Operations. Support had no runs this week.',
  analytics:
    'Runs rose from 30 to 42 and the success rate held at **93%**.\n\nCost was $18.40, up $5.10. Most of it came from Post-deploy checks. Three runs failed, all at the error rate check.',
};
const metrics = {
  runs: 42,
  finished: 42,
  succeeded: 39,
  failed: 3,
  cancelled: 0,
  success_rate: 0.93,
  total_usd: 18.4,
  model_usd: 14.9,
  compute_usd: 1.2,
  assistant_usd: 2.1,
  summaries_usd: 0.2,
  cost_per_run_usd: 0.44,
  duration_p50_ms: 92_000,
  duration_p95_ms: 240_000,
  approval_wait_p50_ms: 1000,
  input_tokens: 120_000,
  output_tokens: 9000,
  cached_tokens: 80_000,
  untied_usd: 0,
};
const settings = {
  enabled: false,
  runner_id: fixture.install,
  runner_group_id: fixture.group,
  profile_id: '',
  org_day_usd: 20,
  org_month_usd: 200,
  user_day_usd: 5,
  instructions: '',
  summaries: { enabled: true, profile_id: 'summaries', model: 'claude-haiku-5-5' },
};

async function fakeApp(page: Page) {
  const asked: Subject[] = [];
  await page.addInitScript(() => {
    localStorage.setItem('runbook.session.kind.v1', 'cookie');
    // Follow the project's color scheme. The app starts light otherwise.
    localStorage.setItem('rb.theme', 'system');
  });
  await page.route('**/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (data: unknown, status = 200) => route.fulfill({ json: data, status });
    const list = (items: unknown[] = []) => json({ items, next_cursor: null });
    const org = `/v1/orgs/${fixture.org}`;
    switch (url.pathname.replace(/^.*\/proxy\/runner\/v1/, '/proxy')) {
      case '/v1/me':
        return json({
          ...fixture.fixtureMe,
          credential: {
            ...fixture.fixtureMe.credential,
            projects: null,
            scopes: [
              'runner:read',
              'runner:admin',
              'runbooks:read',
              'runbooks:write',
              'executions:read',
              'executions:start',
            ],
          },
        });
      case '/v1/meta':
        return json({ capabilities: {} });
      case '/v1/orgs':
        return list([{ ...fixture.fixtureMe.org, title: 'Northstar' }]);
      case org + '/projects':
        return list([fixture.fixtureProject, support]);
      case org + '/runner':
        return json({
          ...fixture.fixtureStatus,
          groups: [{ ...fixture.fixtureStatus.groups[0], all_projects: true }],
        });
      case '/proxy/providers':
        return list([
          { id: 'model', name: 'Anthropic', type: 'anthropic', sharing: { projects: 'all' } },
        ]);
      case '/proxy/profiles':
        return list([
          {
            id: 'summaries',
            provider_id: 'model',
            name: 'Summaries',
            model: 'claude-haiku-5-5',
            options: { effort: 'low' },
            sharing: { projects: 'all' },
          },
        ]);
      case org + '/assistant':
        return route.fulfill({ json: settings, headers: { etag: '"1"' } });
      case org + '/assistant/usage':
        return json({ cost_usd: 2.3 });
      case org + '/summaries': {
        if (route.request().method() === 'GET')
          return json({ status: 404, code: 'resource.not_found' }, 404);
        const { subject } = route.request().postDataJSON() as { subject: Subject };
        asked.push(subject);
        return json({
          text: texts[subject.kind],
          created_at_ms: Date.now(),
          expires_at_ms: Date.now() + 900_000,
          cached: false,
          model: 'claude-haiku-5-5',
          cost_usd: 0.001,
          truncated: subject.kind === 'analytics',
        });
      }
      case org + '/analytics/summary':
        return json({
          current: metrics,
          previous: { ...metrics, runs: 30, total_usd: 13.3 },
          from: url.searchParams.get('from'),
          to: url.searchParams.get('to'),
          tz: 'UTC',
          data_since: '2026-01-01',
        });
      case org + '/analytics/series':
        return json({
          bucket: 'day',
          split: null,
          points: Array.from({ length: 14 }, (_, i) => ({
            ...metrics,
            date: new Date(now - (13 - i) * 24 * HOUR).toISOString().slice(0, 10),
            runs: 3,
            succeeded: i % 5 ? 3 : 2,
            failed: i % 5 ? 0 : 1,
            total_usd: 1 + (i % 4) * 0.3,
          })),
        });
      case `/v1/projects/${fixture.project.id}/runbooks`:
        return list([runbook]);
      case `/v1/projects/${fixture.project.id}/executions`: {
        const status = url.searchParams.get('status');
        return list(status ? runs.filter((r) => status.split(',').includes(r.status)) : runs);
      }
      case '/v1/runbooks/rb_smoke':
        return json(runbook);
      case '/v1/runbooks/rb_smoke/versions/3':
        return json({ source, runbook_version: 3 });
      case '/v1/executions/exe_1':
        return json({ ...runs[0], steps });
      case '/v1/executions/exe_1/report':
        return json({ header: { ...runs[0], steps }, sections: steps });
      case '/v1/executions/exe_1/comments':
        return json({
          can_moderate: false,
          can_post: true,
          recipients: [],
          revision: 0,
          total: 0,
          untrusted_comments: [],
        });
      default:
        return list();
    }
  });
  return asked;
}
async function capture(page: Page, project: string, name: string) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
    .toBeLessThanOrEqual(0);
  if (shots)
    await page.screenshot({ path: `${shots}/${name}-${project}.png`, animations: 'disabled' });
}

const pages: [name: string, path: string, kind: Subject['kind'], ready: RegExp][] = [
  ['run', '/x/exe_1?view=steps', 'run', /Failed at Check error rate/],
  ['runbook', home + '/runbooks/rb_smoke', 'runbook', /Checks a release after it ships. A person/],
  ['home', home, 'project', /One run needs attention/],
  ['analytics', '/settings/organization?tab=analytics', 'analytics', /Runs rose from 30 to 42/],
];
for (const [name, path, kind, text] of pages)
  test(`${name}: summarize by keyboard, fits the page, accessible`, async ({ page }, info) => {
    const asked = await fakeApp(page);
    await page.goto(path);
    const button = page.getByRole('button', { name: 'Summarize', exact: true });
    await button.focus();
    await page.keyboard.press('Enter');
    const card = page.locator('[data-slot="summary"]');
    await expect(card.getByText(text)).toBeVisible();
    await expect(button).toBeFocused();
    expect(asked.map((subject) => subject.kind)).toEqual([kind]);
    if (name === 'runbook') await expect(page.locator('.react-flow__node').first()).toBeVisible();
    await capture(page, info.project.name, name);
    // The same Page at runtime, typed by another playwright-core copy.
    const axePage = page as unknown as ConstructorParameters<typeof AxeBuilder>[0]['page'];
    const axe = await new AxeBuilder({ page: axePage }).include('[data-slot="summary"]').analyze();
    expect(axe.violations).toEqual([]);
    if (name === 'home') {
      await card.getByRole('combobox', { name: 'Summary covers' }).selectOption('All projects');
      await expect(card.getByText(/Across 2 projects/)).toBeVisible();
      await expect(card.getByText(text)).toHaveCount(0);
      await capture(page, info.project.name, 'home-all-projects');
    }
    await card.getByRole('button', { name: 'Dismiss' }).click();
    await expect(card).toHaveCount(0);
    await expect(button).toBeFocused();
  });

test('a link in a summary opens the run without loading the page again', async ({ page }) => {
  await fakeApp(page);
  await page.goto(home);
  await page.getByRole('button', { name: 'Summarize', exact: true }).click();
  const loaded = await page.evaluate(() => performance.timeOrigin);
  await page.getByRole('link', { name: 'failed an hour ago' }).click();
  await expect(page).toHaveURL(/\/x\/exe_1$/);
  await expect(page.getByRole('heading', { name: 'Post-deploy checks' }).first()).toBeVisible();
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(loaded);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(home + '$'));
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(loaded);
});

test('settings and failed refresh', async ({ page }, info) => {
  await fakeApp(page);
  await page.goto('/settings/organization?tab=assistant');
  const summaries = page.getByRole('region', { name: 'Summaries' });
  await expect(summaries.getByRole('checkbox')).toBeChecked();
  await expect(summaries.getByRole('combobox')).toHaveValue('summaries');
  await summaries.scrollIntoViewIfNeeded();
  await capture(page, info.project.name, 'settings');

  await page.goto(home);
  await page.getByRole('button', { name: 'Summarize', exact: true }).click();
  const card = page.locator('[data-slot="summary"]');
  await expect(card.getByText(/One run needs attention/)).toBeVisible();
  await page.route('**/summaries', (route) =>
    route.fulfill({
      status: 429,
      json: { status: 429, code: 'assistant.budget_reached', budget: 'assistant_user:day' },
    }),
  );
  await card.getByRole('button', { name: 'Refresh' }).click();
  await expect(card.getByRole('alert')).toContainText('You reached your daily spending limit');
  await expect(card.getByText(/One run needs attention/)).toBeVisible();
  await capture(page, info.project.name, 'refresh-failed');
});
