import { expect, test, type Page } from '@playwright/test';
import { axeViolations, PHONE } from '../support/fixtures.ts';
import { randomUUID } from 'node:crypto';
import { fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { OWNER, startNative, freePort } from '../oauth/stacks.ts';

type Stack = Awaited<ReturnType<typeof startNative>>;
const group = 'rg_00000000000000000000000001';

async function login(page: Page, stack: Stack, email: string) {
  await page.goto(stack.origin + '/home');
  await page.getByLabel('Email address').fill(email);
  await page.getByRole('button', { name: 'Continue with email' }).click();
  const code = await stack.code(email);
  await page.getByLabel('6-digit code').fill(code);
  // Tells text that never reached the field from a form that missed it.
  await expect(page.getByLabel('6-digit code')).toHaveValue(code);
  await page.getByRole('button', { name: 'Verify code' }).click();
  await expect(page.getByLabel('Email address')).toHaveCount(0);
  const welcome = page.getByRole('dialog').filter({ has: page.getByLabel('Your name') });
  await welcome.getByLabel('Your name').fill(email === OWNER ? 'Alex Rivera' : 'Taylor Lee');
  await welcome.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(welcome).toHaveCount(0);
}

function client(page: Page, origin: string) {
  return async function call(
    path: string,
    data?: unknown,
    token?: string,
    headers: Record<string, string> = {},
  ) {
    const response = await page.request.fetch(origin + path, {
      method: data === undefined ? 'GET' : 'POST',
      data,
      headers: {
        origin,
        'x-runbook-csrf': '1',
        'idempotency-key': randomUUID(),
        ...(token && { authorization: 'Bearer ' + token }),
        ...headers,
      },
    });
    const body = response.status() === 204 ? {} : await response.json();
    if (!response.ok())
      throw Error(path + ' ' + response.status() + ' ' + (body.code ?? body.error));
    return body;
  };
}

const shot = async (page: Page, name: string) => {
  if (process.env.ASSISTANT_SCREENSHOTS)
    await page.screenshot({
      animations: 'disabled',
      path: process.env.ASSISTANT_SCREENSHOTS + '/' + name + '.png',
    });
};
const panel = (page: Page) => page.locator('[data-assistant]');
const button = (page: Page, name: string) => panel(page).getByRole('button', { name, exact: true });
async function ask(page: Page, text: string) {
  const input = panel(page).getByLabel('Message', { exact: true });
  await input.fill(text);
  await input.press('Enter');
}
async function settled(page: Page) {
  await expect(button(page, 'Conversation history')).toBeEnabled();
}
async function open(page: Page) {
  await expect(page.getByRole('button', { name: 'Assistant', exact: true })).toBeVisible();
  await page.keyboard.press('Control+j');
  await expect(panel(page).getByLabel('Message', { exact: true })).toBeFocused();
}
test('assistant from settings to confirmed changes and recovery', async ({ page, browser }) => {
  const stack = await startNative({ web: true });
  let runner: ChildProcess | undefined;
  let keys: string | undefined;
  try {
    const { origin } = stack;
    const call = client(page, origin);
    await login(page, stack, OWNER);
    const me = await call('/v1/me');
    const org = me.org.id;
    const api = '/v1/orgs/' + org + '/assistant';
    expect((await call(api)).enabled).toBe(false);
    await expect(page.getByRole('button', { name: 'Assistant' })).toHaveCount(0);
    await expect(page.getByLabel('Ask the assistant')).toHaveCount(0);
    await page.keyboard.press('Control+j');
    await expect(panel(page)).toHaveCount(0);
    // Enroll a real second factor and step up before configuring the runner.
    const setup = await call('/api/auth/two-factor/enable', {});
    const helper = '../../../auth/tests/support/mfa.mjs';
    const { totp } = await import(helper);
    await call('/api/auth/two-factor/verify-totp', { code: totp(setup.totpURI) });
    await call('/api/auth/two-factor/verify-backup-code', { code: setup.backupCodes[0] });
    const { id: project } = await call('/v1/orgs/' + org + '/projects', {
      slug: 'ops',
      title: 'Operations',
    });
    const port = await freePort();
    const url = 'http://127.0.0.1:' + port;
    const boot = await call('/v1/orgs/' + org + '/runner/bootstrap-tokens', { url });
    const reg = await call(
      '/v1/runner-installs/register',
      { url, version: '0.1.0', contract_version: 1 },
      boot.token,
    );
    const install = '/v1/runner-installs/' + reg.install_id;
    await call(
      install + '/runners',
      { name: 'runner-1', group_id: group, group_name: 'Operations', version: '0.1.0' },
      reg.join_token,
    );
    await call(install + '/heartbeat', { groups: [], runners: [] }, reg.directory_token);
    const original =
      'metadata: {id: daily, title: Daily}\nspec:\n  steps:\n    - id: check\n      title: Check latency\n      actor: human\n      instructions: Check the p95 chart.\n    - id: record\n      title: Record findings\n      actor: human\n';
    const source = original.replace('Check latency', 'Check p95 latency');
    const books = '/v1/projects/' + project + '/runbooks';
    const { runbook_id: rb } = await call(books, { source: original });
    const { runbook_id: gate } = await call(books, {
      source: JSON.stringify({
        metadata: { id: 'incident' },
        spec: {
          steps: [
            {
              id: 'gate',
              approval: {
                prompt: 'Deploy?',
                options: ['ship', 'hold'],
                approvers: { users: [me.user.id] },
              },
            },
          ],
        },
      }),
    });
    const draft = await page.request.get(origin + '/v1/runbooks/' + gate + '/draft');
    await call('/v1/runbooks/' + gate + '/versions', {}, undefined, {
      'if-match': draft.headers()['etag']!,
    });
    const { id: execution } = await call('/v1/projects/' + project + '/executions', {
      runbook: gate,
    });
    const run = '/v1/executions/' + execution;
    await expect.poll(async () => (await call(run)).steps?.[0]?.id).toBeTruthy();
    const step = (await call(run)).steps[0].id;
    keys = mkdtempSync(join(tmpdir(), 'assistant-vault-'));
    runner = fork(new URL('./runner.mjs', import.meta.url), [], {
      execArgv: ['--conditions=development'],
      env: {
        TMPDIR: keys,
        PATH: process.env.PATH,
        RUNNER_TEST_DATABASE_URL: process.env.DATABASE_URL,
      },
    });
    runner.send({
      coreUrl: origin,
      orgId: org,
      installId: reg.install_id,
      group,
      port,
      project,
      rb,
      source,
      execution,
      step,
      releaseToken: reg.release_token,
    });
    await Promise.race([
      once(runner, 'message'),
      once(runner, 'exit').then(() => {
        throw Error('Runner exited during setup');
      }),
    ]);
    await test.step('Enable Assistant with the default limits', async () => {
      await page.goto(origin + '/settings/organization?tab=assistant');
      for (const [name, value] of [
        ['Organization per day', 20],
        ['Organization per month', 200],
        ['Per person per day', 5],
      ] as const)
        await expect(page.getByLabel(name)).toHaveValue(String(value));
      await page.getByRole('combobox', { name: 'Runner group' }).selectOption(group);
      await page.getByRole('combobox', { name: /^Model profile/ }).selectOption('fast');
      await page.getByRole('checkbox', { name: /Enable/ }).check();
      await page.getByRole('button', { name: 'Save changes' }).click();
      await expect(page.getByRole('button', { name: 'Assistant', exact: true })).toBeVisible();
      await expect(page.getByText(/spent this month/)).toBeVisible();
      await shot(page, 'settings');
    });
    const first =
      await test.step('Stream a general answer from Home and count its cost once', async () => {
        await page.goto(origin + '/home');
        await page.getByLabel('Ask the assistant').fill('What is next?');
        await page.getByLabel('Ask the assistant').press('Enter');
        await expect(page.getByText('Ready to review the release.', { exact: true })).toBeVisible();
        await expect(button(page, 'Stop')).toBeVisible();
        runner!.send('resume');
        await settled(page);
        const list = async () => (await call(api + '/conversations')).items;
        const first = (await list())[0].id;
        const chat = await call(api + '/conversations/' + first);
        expect(chat.messages[0].subject).toBeUndefined();
        const cost = chat.messages[1].cost_usd;
        expect(cost).toBeGreaterThan(0);
        await shot(page, 'home');
        const summary = page.waitForResponse(
          (r) => r.url().includes('/analytics/summary?') && r.ok(),
        );
        await page.goto(origin + '/settings/organization?tab=analytics');
        const totals = (await (await summary).json()).current;
        expect(totals.assistant_usd).toBeCloseTo(cost, 8);
        expect(totals.total_usd).toBeCloseTo(cost, 8);
        const tile = page.locator('dt').filter({ hasText: /^Assistant$/ });
        await expect(tile).toHaveCount(1);
        await expect(tile.locator('..').locator('dd').first()).toHaveText('<$0.01');
        await shot(page, 'analytics');
        return first;
      });
    const readDraft = () => call('/v1/runbooks/' + rb + '/draft');
    const lines = page.getByTestId('yaml-editor').locator('.view-line');
    await test.step('Review the complete edit, check accessibility and dismiss it', async () => {
      await page.goto(origin + '/p/ops/runbooks/' + rb + '/editor');
      await page.getByRole('tab', { name: 'YAML' }).click();
      await expect(lines.filter({ hasText: /Check\slatency/ })).toBeVisible();
      await open(page);
      await button(page, 'Runbook · Daily').press('Enter');
      for (const kind of ['Functions', 'Skills', 'Agents'])
        await expect(page.getByRole('button', { name: kind, exact: true })).toBeVisible();
      await shot(page, 'picker');
      await page.keyboard.press('Escape');
      await ask(page, 'Change the check to p95 latency.');
      await expect(button(page, 'Confirm')).toBeEnabled();
      expect(await readDraft()).toMatchObject({ source: original, revision: 1 });
      await expect(panel(page)).not.toContainText('Save runbook draft · done');
      const fields = panel(page).locator('dl');
      await expect(fields.getByText('Daily', { exact: true })).toBeVisible();
      await expect(fields.getByText('Operations', { exact: true })).toBeVisible();
      await expect(fields.getByText('Based on revision')).toBeVisible();
      await expect(panel(page).getByText(/Saves revision 2 of the draft/)).toBeVisible();
      for (const [name, id] of [
        ['Daily, runbook ID', rb],
        ['Operations, project ID', project],
      ] as const) {
        const toggle = fields.getByLabel(name, { exact: true });
        await toggle.press('Enter');
        await expect(fields.getByText(id, { exact: true })).toBeVisible();
        await toggle.press('Enter');
        await expect(fields.getByText(id, { exact: true })).toBeHidden();
      }
      const diff = panel(page).locator('[data-slot="diff-view"]');
      await expect(diff).toContainText('Check latency');
      await expect(diff).toContainText('Check p95 latency');
      for (const [size, viewport] of [
        ['wide', { width: 1440, height: 960 }],
        ['phone', PHONE],
      ] as const) {
        await page.setViewportSize(viewport);
        for (const theme of ['light', 'dark']) {
          await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
          await expect(button(page, 'Confirm')).toBeVisible();
          await button(page, 'Confirm').click({ trial: true });
          await button(page, 'Confirm').press('Tab');
          await expect(button(page, 'Dismiss')).toBeFocused();
          await page.keyboard.press('Shift+Tab');
          await expect(button(page, 'Confirm')).toBeFocused();
          expect
            .soft(await axeViolations(page, { include: '[data-assistant]', exceptions: 'include' }))
            .toEqual([]);
          await shot(page, size + '-' + theme);
        }
      }
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
      await button(page, 'Dismiss').press('Enter');
      await expect(panel(page).getByText('Dismissed', { exact: true })).toBeVisible();
      expect(await readDraft()).toMatchObject({ source: original, revision: 1 });
    });

    await test.step('Keep the owner’s chat private and refuse a viewer’s edit', async () => {
      await call('/v1/orgs/' + org + '/invitations', {
        email: 'viewer@example.test',
        role: 'member',
        projects: [{ project, role: 'viewer' }],
      });
      const member = await browser.newPage();
      try {
        await login(member, stack, 'viewer@example.test');
        const viewer = client(member, origin);
        const identity = await viewer('/v1/me');
        expect(identity.org.role).toBe('member');
        expect(identity.credential.scopes).not.toContain('runbooks:write');
        const denied = await member.request.get(origin + api + '/conversations/' + first);
        expect(denied.status()).toBe(404);
        await member.goto(origin + '/p/ops/runbooks/' + rb + '/editor');
        await open(member);
        await ask(member, 'Change the check to p95 latency.');
        await button(member, 'Confirm').click();
        await expect(panel(member)).toContainText('Change failed');
        await expect(
          panel(member).getByText(/You don’t have permission to make this change/),
        ).toBeVisible();
        await settled(member);
        await shot(member, 'viewer');
        expect(await readDraft()).toMatchObject({ source: original, revision: 1 });
      } finally {
        await member.close();
      }
    });

    await test.step('Refresh the open editor after Confirm without navigating', async () => {
      const before = await page.evaluate(() => performance.timeOrigin);
      await button(page, 'New conversation').click();
      await ask(page, 'Change the check to p95 latency.');
      await expect(button(page, 'Confirm')).toBeEnabled();
      expect(await readDraft()).toMatchObject({ source: original, revision: 1 });
      await button(page, 'Confirm').press('Enter');
      await expect(panel(page)).toContainText('Change applied');
      expect(await readDraft()).toMatchObject({ source, revision: 2 });
      await expect(lines.filter({ hasText: /Check\sp95\slatency/ })).toBeVisible();
      expect(await page.evaluate(() => performance.timeOrigin)).toBe(before);
      await expect(panel(page).getByText(/^Saved draft revision 2/)).toBeVisible();
      await expect(panel(page).getByText(/^Saves revision/)).toHaveCount(0);
      await settled(page);
      await shot(page, 'confirmed');
    });

    await test.step('Only record the vote after explicit confirmation', async () => {
      await button(page, 'New conversation').click();
      await ask(page, 'Show approval for the release.');
      const review = panel(page).getByRole('region', { name: 'Approval review' });
      await expect(review.getByRole('link', { name: 'Open full page' })).toHaveAttribute(
        'href',
        origin + '/x/' + execution + '?step=' + step,
      );
      const decisions = async () => (await call(run + '/document')).sections[0].approval.decisions;
      await expect(review.getByText('Deploy?')).toBeVisible();
      await expect(review.getByText('1 approval needed')).toBeVisible();
      await settled(page);
      expect(await decisions()).toHaveLength(0);
      await shot(page, 'approval');
      await review.getByRole('button', { name: /^ship$/i }).press('Enter');
      const confirm = page.getByRole('alertdialog');
      await expect(confirm).toBeVisible();
      expect(await decisions()).toHaveLength(0);
      await confirm.getByRole('button', { name: /^ship$/i }).press('Enter');
      await expect(review.getByText('Vote recorded.')).toBeVisible();
      expect(await decisions()).toMatchObject([{ option: 'ship' }]);
    });

    await test.step('Summarize every page, reopen a saved summary and count its cost', async () => {
      const card = page.locator('[data-slot="summary"]');
      const start = page.getByRole('button', { name: 'Summarize', exact: true });
      const pages = {
        project: '/p/ops',
        runbook: '/p/ops/runbooks/' + rb,
        run: '/x/' + execution,
        analytics: '/settings/organization?tab=analytics',
      };
      await page.goto(origin + pages.project);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expect(start).toHaveCount(0);
      await page.goto(origin + '/settings/organization?tab=assistant');
      const settings = page.getByRole('region', { name: 'Summaries' });
      await settings.getByRole('combobox').selectOption('fast');
      await settings.getByRole('checkbox').check();
      await page.getByRole('button', { name: 'Save changes' }).click();
      await expect
        .poll(async () => (await call(api)).summaries)
        .toMatchObject({ enabled: true, profile_id: 'fast' });
      await shot(page, 'summary-settings');
      let count = 0;
      for (const [name, path] of Object.entries(pages)) {
        await page.goto(origin + path);
        await start.click();
        await expect(card.getByText('Summary ' + ++count + ' is ready.')).toBeVisible();
        await expect(card.getByText(/Summarized just now · claude-opus-5-6/)).toBeVisible();
        await shot(page, 'summary-' + name);
        if (name === 'project') {
          await card.getByRole('combobox', { name: 'Summary covers' }).selectOption('All projects');
          await expect(card.getByText('Summary ' + ++count + ' is ready.')).toBeVisible();
        }
      }
      // Reopening costs nothing. Refresh asks the model again.
      await page.goto(origin + pages.run);
      await start.click();
      await expect(card.getByText('Summary 4 is ready.')).toBeVisible();
      await card.getByRole('button', { name: 'Refresh' }).click();
      await expect(card.getByText('Summary 6 is ready.')).toBeVisible();
      const totals = page.waitForResponse((r) => r.url().includes('/analytics/summary?') && r.ok());
      await page.goto(origin + pages.analytics);
      const current = (await (await totals).json()).current;
      expect(current.summaries_usd).toBeGreaterThan(0);
      // `untied_usd` overlaps the assistant and summaries, so leave it out.
      const parts = ['model_usd', 'compute_usd', 'assistant_usd', 'summaries_usd'];
      expect(current.total_usd).toBeCloseTo(
        parts.reduce((sum, key) => sum + (current[key] ?? 0), 0),
        8,
      );
      await expect(page.locator('dt').filter({ hasText: /^Summaries$/ })).toHaveCount(1);
    });

    for (const mode of ['stop', 'reload', 'restart']) {
      await test.step('Continue in the same conversation after ' + mode, async () => {
        await page.goto(origin + '/home');
        await open(page);
        const prompt = 'Wait for ' + mode;
        const creation = page.waitForResponse(
          (r) => r.url().endsWith('/conversations') && r.status() === 201,
        );
        await ask(page, prompt);
        const { id } = await (await creation).json();
        const read = () => call(api + '/conversations/' + id);
        await expect(
          panel(page).getByText('Reviewing the deployment.', { exact: true }),
        ).toBeVisible();
        await expect(button(page, 'Stop')).toBeEnabled();
        if (mode === 'stop') {
          await button(page, 'Stop').press('Enter');
          await expect(panel(page).getByText('Reply stopped.')).toBeVisible();
        } else if (mode === 'reload') await page.reload();
        else await stack.restart();
        await expect.poll(async () => (await read()).messages.length).toBe(2);
        runner!.send('resume');
        const saved = await read();
        expect(saved.messages[1].termination).toBe('stopped');
        if (mode !== 'reload') await page.reload();
        await open(page);
        await button(page, 'Conversation history').press('Enter');
        await button(page, saved.title).press('Enter');
        await expect(panel(page).getByText(prompt, { exact: true })).toBeVisible();
        await settled(page);
        await ask(page, 'Continue with the release.');
        await expect(
          panel(page).getByText('Ready to review the release.', { exact: true }),
        ).toBeVisible();
        await settled(page);
        expect((await read()).messages).toHaveLength(4);
        if (mode === 'restart') await shot(page, 'recovered');
      });
    }
  } finally {
    try {
      if (runner?.connected) {
        const closed = once(runner, 'exit');
        runner.disconnect();
        expect((await closed)[0]).toBe(0);
      }
    } finally {
      if (keys) rmSync(keys, { recursive: true, force: true });
      await stack.stop();
    }
  }
});
