import { expect, test } from '@playwright/test';
import { template } from '../../src/features/functions/contract.ts';
import * as fixture from './fixtures.ts';

const source = `apiVersion: therunbook.app/v1
kind: Runbook
metadata: { id: greet, title: Greet }
spec:
  steps:
    - id: greet
      title: Greet a visitor
      run:
        runtime: python@3.12
        inputs:
          name: { type: string, required: true }
        script: |
${template('python', true)
  .trimEnd()
  .split('\n')
  .map((line) => `          ${line}`)
  .join('\n')}
      with: { name: Runbook }
      outputs:
        greeting: { type: string }
`;
const runbook = 'rb_function_fixture';
const pin = {
  environment_id: 'python-312',
  environment_version: 1,
  profile: 'python@3.12',
  release: '3.12.10',
  image_digest: 'sha256:fixture',
};

test('edits, validates, tests and reviews the exact saved function step', async ({ page }) => {
  test.setTimeout(30_000);
  let draft = source;
  let revision = 1;
  let testStarted = false;
  let published = false;
  await page.addInitScript(() => {
    localStorage.setItem('runbook.session.kind.v1', 'cookie');
    localStorage.setItem('rb.editor.tab', 'graph');
  });

  await page.route('**/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
      route.fulfill({ json: body, status, headers });
    const etag = () => ({ etag: `"r${revision}"` });
    switch (path) {
      case '/v1/meta':
        return json({ capabilities: { functions: true } });
      case '/v1/me':
        return json({
          ...fixture.fixtureMe,
          credential: {
            ...fixture.fixtureMe.credential,
            scopes: [
              'runbooks:read',
              'runbooks:write',
              'runbooks:publish',
              'project:admin',
              'runner:read',
            ],
          },
        });
      case '/v1/orgs':
        return json({ items: [{ id: fixture.org, name: 'Northstar', slug: 'northstar' }] });
      case `/v1/orgs/${fixture.org}/projects`:
        return json({ items: [fixture.fixtureProject] });
      case `/v1/orgs/${fixture.org}/runner`:
        return json({
          ...fixture.fixtureStatus,
          runners: fixture.fixtureStatus.runners.map((runner) => ({
            ...runner,
            last_heartbeat_at: Date.now(),
            functions: {
              protocol_version: 1,
              environments: [pin],
              catalog: [{ name: pin.profile, status: 'available', pin }],
            },
          })),
        });
      case `/v1/projects/${fixture.project.id}/function-policy`:
        return json(
          { enabled: true, editors_can_publish: false, group_id: fixture.group, revision: 1 },
          200,
          { etag: '"function-policy-1"' },
        );
      case `/v1/projects/${fixture.project.id}/function-tests`: {
        expect(route.request().headers()['x-runbook-csrf']).toBe('1');
        const request = route.request().postDataJSON();
        expect(request.inputs).toEqual({ name: 'Ada' });
        if (request.source.split('\n').some((line: string) => line.startsWith('def invalid(')))
          return json(
            {
              code: 'spec.validation_failed',
              title: 'Validation failed',
              errors: [
                {
                  code: 'spec.function_syntax',
                  message: 'Invalid Python syntax',
                  path: '/source',
                  line: 1,
                  column: 1,
                },
              ],
            },
            422,
          );
        expect(request.source).toContain('Hello,');
        if (request.preview)
          return json({ status: 'validated', eligible_connections: [], excluded_connections: [] });
        testStarted = true;
        return json({ id: 'test_fixture', status: 'queued' }, 202);
      }
      case `/v1/projects/${fixture.project.id}/function-tests/test_fixture`:
        expect(testStarted).toBe(true);
        return json({
          id: 'test_fixture',
          status: 'succeeded',
          outputs: { greeting: 'Hello, Ada' },
          duration_ms: 23,
          exit_code: 0,
        });
      case `/v1/runbooks/${runbook}`:
        return json({
          runbook_id: runbook,
          project_id: fixture.project.id,
          slug: 'greet',
          title: 'Greet',
          draft_revision: revision,
          latest_version: published ? 1 : null,
          origin: 'direct',
          archived: false,
        });
      case `/v1/runbooks/${runbook}/draft`:
        if (method === 'PATCH') {
          expect(route.request().headers()['if-match']).toBe(etag().etag);
          draft = route.request().postDataJSON().source;
          revision++;
          return json({ source: draft, revision, diagnostics: [] }, 200, etag());
        }
        return json({ runbook_id: runbook, revision, source: draft, diagnostics: [] }, 200, etag());
      case `/v1/runbooks/${runbook}/publish-review`:
        expect(route.request().headers()['if-match']).toBe(etag().etag);
        expect(draft).toContain('# reviewed');
        return json(
          {
            review_token: 'exact-draft-review',
            diagnostics: [],
            blockers: [],
            functions: [
              {
                before: null,
                after: {
                  node: 'greet',
                  source_digest: 'code',
                  execution: { environment: pin },
                  connections: {},
                },
              },
            ],
            artifacts: { code: '# reviewed def invalid(\n' + template('python', true) },
          },
          200,
          etag(),
        );
      case `/v1/runbooks/${runbook}/publish-review/confirm`:
        expect(route.request().headers()['if-match']).toBe(etag().etag);
        expect(route.request().postDataJSON()).toEqual({ review_token: 'exact-draft-review' });
        published = true;
        return json({ runbook_id: runbook, runbook_version: 1 });
      default:
        return json({ items: [] });
    }
  });

  await page.goto(`/p/${fixture.project.slug}/runbooks/${runbook}/editor`);
  await page.getByRole('button', { name: /^Greet a visitor,/ }).click();
  const code = page.getByTestId('function-editor').getByRole('textbox').first();
  await code.focus();
  await page.keyboard.press('Control+Home');
  await page.keyboard.insertText('def invalid(\n');
  await page.getByRole('button', { name: 'Test run', exact: true }).click();
  await page.getByLabel('name (string, required)').fill('Ada');
  await page.getByRole('button', { name: 'Review test inputs' }).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('Invalid Python syntax');
  await page.keyboard.press('Escape');
  await page
    .getByTestId('function-editor')
    .locator('.view-line')
    .filter({ hasText: 'def invalid(' })
    .click();
  await page.keyboard.press('Home');
  await page.keyboard.insertText('# reviewed ');
  await page.getByRole('button', { name: 'Test run', exact: true }).click();
  await expect(page.getByLabel('name (string, required)')).toHaveValue('Ada');
  await page.getByRole('button', { name: 'Review test inputs' }).click();
  await page.getByRole('button', { name: 'Start test' }).click();
  await expect(page.getByText('Hello, Ada')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Save draft' }).click();
  await page.getByRole('button', { name: 'Review and publish' }).click();
  await expect(page.getByRole('dialog')).toContainText('draft revision 2');
  await expect(page.getByRole('dialog').getByText('python@3.12 · 3.12.10')).toBeVisible();
  await page.getByRole('button', { name: 'Publish reviewed version' }).click();
  await expect(page.getByText('Published v1.')).toBeVisible();
});
