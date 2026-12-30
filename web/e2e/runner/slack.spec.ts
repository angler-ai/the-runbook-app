import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import * as fixture from './fixtures.ts';

// The browser uses the runner suite's local API fixtures. With DATABASE_URL
// (private test database only) and SLACK_REPLY_TEST pointing to the compiled
// runbook-server slack_replies test executable, pass the actual draft on to
// the PostgreSQL start and delivery passes with their fake Slack transport.
test('connect an app and publish the Slack agent sample', async ({ page }) => {
  const apps: { id: string; slug: string; name: string; follow_ups: boolean }[] = [];
  let source = '';
  const rb = 'rb_slack';
  const org = '/v1/orgs/' + fixture.org;
  const project = '/v1/projects/' + fixture.project.id;
  const draft = () => ({ runbook_id: rb, revision: 1, source, diagnostics: [] });
  await page.addInitScript(() => localStorage.setItem('runbook.session.kind.v1', 'cookie'));
  await page.route('**/v1/**', async (route) => {
    const req = route.request();
    const post = req.method() === 'POST';
    const json = (body: unknown, status = 200) =>
      route.fulfill({ json: body, status, headers: { etag: '"r1"' } });
    switch (new URL(req.url()).pathname) {
      case '/v1/meta':
        return json({ capabilities: { v07_formats: true } });
      case '/v1/me':
        return json({
          ...fixture.fixtureMe,
          credential: {
            ...fixture.fixtureMe.credential,
            scopes: [
              'runbooks:read',
              'runbooks:write',
              'runbooks:publish',
              'runner:read',
              'project:admin',
              'org:admin',
            ],
          },
        });
      case '/v1/orgs':
        return json({ items: [fixture.fixtureMe.org] });
      case org + '/projects':
        return json({ items: [fixture.fixtureProject] });
      case org + '/runner':
        return json(fixture.fixtureStatus);
      case org + '/slack-apps/manifest':
        return json({ id: 'sla_test', manifest: { features: { agent_view: {} } } });
      case org + '/slack-apps/sla_test/manifest':
        return json({
          features: { agent_view: {} },
          oauth_config: { scopes: { bot: [] } },
          settings: { event_subscriptions: { bot_events: [] }, interactivity: {} },
        });
      case org + '/slack-apps': {
        if (!post) return json({ items: apps });
        const { id, name, slug, follow_ups } = req.postDataJSON();
        apps.push({ id, name, slug, follow_ups });
        return json(apps[0], 201);
      }
      case `/v1/runners/${fixture.install}/proxy/runner/v1/projects/${fixture.project.id}/agents`:
        return json({
          items: ['quick-help', 'research'].map((name) => ({
            name,
            group_id: fixture.group,
            status: 'active',
            current_version_id: 'v1',
            ceiling: { tools: [], hosts: [], credentials: [] },
          })),
        });
      case project + '/runbooks':
        if (!post) return json({ items: [] });
        source = req.postDataJSON().source;
        return json(draft(), 201);
      case project + '/runbooks/slack-agent':
        return json({ code: 'resource.not_found' }, 404);
      case '/v1/runbooks/' + rb:
        return json({
          runbook_id: rb,
          slug: 'slack-agent',
          title: 'Slack agent',
          archived: false,
          origin: 'ui',
          latest_version: null,
        });
      case '/v1/runbooks/' + rb + '/draft':
        return json(draft());
      case '/v1/runbooks/' + rb + '/versions':
        return json({ runbook_id: rb, runbook_version_id: 'rbv_1', runbook_version: 1 }, 201);
      default:
        return json({ items: [] });
    }
  });
  await page.goto('/settings/organization?tab=slack-apps');
  await page.getByRole('button', { name: 'Add app' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Name', { exact: true }).fill('Help');
  const slug = dialog.getByLabel('App slug');
  await slug.fill('help--desk');
  await expect(slug).toHaveJSProperty('willValidate', true);
  expect(await slug.evaluate((input: HTMLInputElement) => input.validity.patternMismatch)).toBe(
    true,
  );
  await slug.fill('help-desk');
  expect(await slug.evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(true);
  await slug.fill('help');
  await dialog.getByLabel('Allow follow-ups').check();
  await dialog.getByRole('button', { name: 'Show manifest' }).click();
  await dialog.getByLabel('Slack app ID').fill('A1');
  await dialog.getByLabel('Bot token').fill('fixture');
  await dialog.getByLabel('Signing secret').fill('fixture');
  await dialog.getByRole('button', { name: 'Save app' }).click();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toHaveCount(0);
  await page.goto('/p/operations/runbooks');
  await page.getByRole('button', { name: 'New runbook' }).click();
  await dialog.getByText('From a template', { exact: true }).click();
  await dialog.getByLabel('Slack agent', { exact: true }).check();
  await dialog.getByLabel(/Follow up in threads/).check();
  await dialog.getByRole('button', { name: 'Continue to the builder' }).click();
  await page.getByRole('button', { name: 'Save draft' }).click();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm publication' }).click();
  await expect(page.getByTestId('editor-notice')).toHaveText('Published v1.');
  expect(source).toBe(
    readFileSync(
      new URL('../../../scripts/dev/review-runbooks/slack-agent.yaml', import.meta.url),
      'utf8',
    ),
  );
  if (process.env.SLACK_REPLY_TEST) {
    const result = execFileSync(
      process.env.SLACK_REPLY_TEST,
      ['--ignored', '--exact', 'browser_slack_agent_mention'],
      {
        encoding: 'utf8',
        env: { ...process.env, SLACK_BROWSER_DRAFT: source },
      },
    );
    expect(result).toContain('1 passed');
  }
});
