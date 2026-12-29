// Run with node e2e/mcp-graph.ts [screenshot-directory]. No API or dev server.
import type * as Axe from 'axe-core';
import { chromium, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';

// Injected in the sandbox by Playwright for accessibility checks.
declare const axe: typeof Axe;

const html = readFileSync('../crates/runbook-mcp/resources/graph.html', 'utf8').replace(
  '__RUNBOOK_ORIGIN__',
  'https://instance.test',
);
const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => errors.push(r.url()));
  await page.setContent(`<style>body{margin:0}iframe{border:0;width:600px}</style><iframe sandbox="allow-scripts"></iframe>
<script>
window.messages=[];
const frame=document.querySelector('iframe');
onmessage=({source,data})=>{
 if(source!==frame.contentWindow)return;
 messages.push(data);
 if(data.method==='ui/initialize')source.postMessage({jsonrpc:'2.0',id:data.id,result:{protocolVersion:'2026-01-26',hostCapabilities:{openLinks:{}},hostContext:{theme:'light'}}},'*');
 if(data.method==='ui/notifications/size-changed')frame.style.height=data.params.height+'px';
}
</script>`);
  const frame = page.locator('iframe');
  await frame.evaluate((el, src) => {
    (el as HTMLIFrameElement).srcdoc = src;
  }, html);
  const app = page.frameLocator('iframe');
  const send = (method: string, params: unknown, id?: number) =>
    frame.evaluate((el, msg) => (el as HTMLIFrameElement).contentWindow!.postMessage(msg, '*'), {
      jsonrpc: '2.0',
      method,
      params,
      ...(id ? { id } : {}),
    });
  const notify = (method: string, params: unknown) => send('ui/notifications/' + method, params);
  const received = (method: string) =>
    page.evaluate(
      (name) =>
        (window as Window & { messages?: { method: string; params: unknown }[] }).messages?.find(
          (m) => m.method === name,
        )?.params,
      method,
    );
  const shot = async (name: string) => {
    await page.mouse.move(900, 10);
    const context = page.frames()[1]!;
    if (name === 'waiting')
      await context.addScriptTag({ path: 'node_modules/axe-core/axe.min.js' });
    const violations = await context.evaluate(async () => {
      return (await axe.run(document)).violations.map((v) => [v.id, v.nodes[0]?.failureSummary]);
    });
    assert.deepEqual(violations, [], name);
    if (process.argv[2]) await frame.screenshot({ path: join(process.argv[2], name + '.png') });
  };
  await expect.poll(() => received('ui/notifications/initialized')).toBeDefined();
  assert.equal(
    ((await received('ui/initialize')) as { protocolVersion: string }).protocolVersion,
    '2026-01-26',
  );
  await notify('tool-input', { arguments: { source: 'ignored' } });
  await expect(app.getByText(/waiting/i)).toBeVisible();
  await expect.poll(() => received('ui/notifications/size-changed')).toBeDefined();
  await shot('waiting');
  await app
    .locator('body')
    .evaluate(() =>
      window.postMessage(
        { jsonrpc: '2.0', method: 'ui/notifications/tool-cancelled', params: {} },
        '*',
      ),
    );
  await page.waitForTimeout(50);
  await expect(app.getByText(/waiting/i)).toBeVisible();
  const node = (
    id: string,
    title: string,
    kind = 'task',
    executor = 'agent',
    needs: string[] = [],
  ) => ({ id, title, kind, executor, needs });
  const one = node('prepare', 'Prepare release');
  const graph = {
    title: 'Production release',
    version: 3,
    runbook_id: 'rb_one',
    href: 'https://instance.test/p/prod/runbooks/rb_one',
    valid: true,
    problems: [],
    nodes: [one],
    edges: [],
  };
  const result = (g: unknown) => notify('tool-result', { _meta: { 'therunbook.app/graph': g } });
  const legacy = { structuredContent: { graph: { ...graph, title: 'Legacy result' } } };
  await notify('tool-result', legacy);
  await expect(app.getByText('Legacy result')).toBeVisible();
  await notify('tool-result', { ...legacy, _meta: { 'therunbook.app/graph': graph } });
  await expect(app.getByText(graph.title)).toBeVisible();
  await expect(app.getByText(one.title)).toBeVisible();
  await shot('single');
  await app.getByRole('button', { name: 'Open in The Runbook' }).click();
  await expect.poll(() => received('ui/open-link')).toEqual({ url: graph.href });
  const nodes = [
    { ...one, change: 'changed' },
    node('checks', 'Preflight checks', 'parallel', 'system', ['prepare']),
    { ...node('test', 'Run smoke tests', 'task', 'agent', ['checks']), change: 'added' },
    { ...node('review', 'Review changes', 'approval', 'human', ['checks']), change: 'removed' },
    node('deploy', 'Deploy to production', 'task', 'human', ['test', 'review']),
  ];
  const edges = nodes.flatMap((n) => n.needs.map((from) => ({ from, to: n.id })));
  await result({ ...graph, nodes, edges });
  await expect(app.getByText('Preflight checks')).toBeVisible();
  await shot('diff');
  await notify('host-context-changed', { theme: 'dark' });
  await frame.evaluate((el) => ((el as HTMLIFrameElement).style.width = '336px'));
  await result({
    ...graph,
    href: 'https://evil.test/p/prod/runbooks/rb_one',
    valid: false,
    nodes: [{ ...one, title: '<img src=x onerror=alert(1)>' }],
    problems: [{ step_id: 'prepare', message: 'Choose a valid actor for this step.' }],
  });
  await expect(app.getByRole('button', { name: 'Open in The Runbook' })).toHaveCount(0);
  await app
    .getByText(/<img src/)
    .first()
    .click();
  await expect(app.locator('img')).toHaveCount(0);
  await expect(app.getByText(/Choose a valid actor/).first()).toBeVisible();
  await result({
    ...graph,
    valid: false,
    href: undefined,
    problems: [{ step_id: 'prepare', message: 'Choose a valid actor for this step.' }],
  });
  await app.getByText(one.title).click();
  await expect(app.getByText(/Choose a valid actor/)).toBeVisible();
  await shot('problem');
  const many = Array.from({ length: 80 }, (_, i) =>
    node(String(i), 'Step ' + (i + 1), 'task', 'agent', i ? [String(i - 1)] : []),
  );
  await result({
    ...graph,
    nodes: many,
    edges: many.slice(1).map((n, i) => ({ from: String(i), to: n.id })),
  });
  await expect(app.getByText('Step 1', { exact: true })).toBeVisible();
  await shot('eighty');
  const first = app.getByRole('button', { name: /Step 1 agent$/i });
  await first.press('End');
  const last = app.getByRole('button', { name: /Step 80 agent$/i });
  await expect(last).toBeFocused();
  await last.press('Enter');
  await expect(app.getByRole('region', { name: 'Step details' })).toContainText('Needs 78');
  await last.press('Escape');
  await last.press('Home');
  await expect(first).toBeFocused();
  const pane = app.getByRole('group', { name: 'Runbook graph' });
  await page.mouse.move(12, 350);
  await page.mouse.down();
  await page.mouse.move(12, 145, { steps: 8 });
  await page.mouse.up();
  assert.ok(await pane.evaluate((el) => el.scrollTop > 160));
  await app.getByRole('button', { name: 'Reset view' }).click();
  await expect.poll(() => pane.evaluate((el) => el.scrollTop)).toBe(0);
  await app.getByRole('button', { name: 'Fit graph' }).click();
  await expect(app.locator('output')).toHaveText('3%');
  await app.getByRole('button', { name: 'Zoom in' }).click();
  await expect(app.locator('output')).toHaveText('4%');
  await app.getByRole('button', { name: 'Step list' }).click();
  await expect(app.getByRole('listitem')).toHaveCount(80);
  await shot('list');
  await notify('tool-result', {
    ...legacy,
    _meta: { 'therunbook.app/graph': { omitted: 'too_large' } },
  });
  await expect(app.getByText(/too large/i)).toBeVisible();
  await shot('oversize');
  await result(null);
  await expect(app.getByText(/no graph/i)).toBeVisible();
  await shot('missing');
  await notify('tool-cancelled', { reason: 'Stopped by user' });
  await expect(app.getByText(/cancelled/i)).toBeVisible();
  await send('ui/resource-teardown', {}, 88);
  await page.waitForFunction(() =>
    (window as Window & { messages?: { id: number; result?: object }[] }).messages?.some(
      (m) => m.id === 88 && !!m.result,
    ),
  );
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
