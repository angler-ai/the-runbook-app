import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadPages, markdown, publishPages } from '../agent-docs.mjs';

test('converts Starlight components and preserves fenced examples', () => {
  const body = [
    "import { Aside } from '@astrojs/starlight/components';",
    '<Aside type="tip" title="Try this">',
    'Use the example.',
    '',
    '```md',
    '<Aside type="note">',
    '## A code sample',
    '```',
    '</Aside>',
    '<TabItem label="Docker">',
    'Use compose.',
    '</TabItem>',
    '<LinkCard title="Read more" href="/runner/" description="Runner setup." />',
    ':::note[Offline]',
    'No external connection needed.',
    ':::',
  ].join('\n');
  const result = markdown(body);
  assert.doesNotMatch(result, /import |TabItem|LinkCard|:::note/);
  assert.match(result, /> \*\*Try this\*\*\n>\n> Use the example\./);
  assert.match(result, /> ```md\n> <Aside type="note">\n> ## A code sample\n> ```/);
  assert.match(result, /\*\*Docker\*\*\n\nUse compose\./);
  assert.match(result, /\[Read more\]\(\/runner\/\) — Runner setup\./);
  assert.match(result, /> \*\*Offline\*\*\n>\n> No external connection needed\./);
});

test('publishes one index entry and a Markdown copy for every source page', () => {
  const pages = loadPages();
  assert.ok(pages.length > 50);
  assert.equal(new Set(pages.map((p) => p.path)).size, pages.length);
  const dir = mkdtempSync(join(tmpdir(), 'runbook-agent-docs-'));
  try {
    publishPages(pages, dir, 'https://docs.example');
    const index = readFileSync(join(dir, 'llms.txt'), 'utf8');
    const full = readFileSync(join(dir, 'llms-full.txt'), 'utf8');
    for (const page of pages) {
      assert.ok(page.description);
      assert.ok(index.includes(`(https://docs.example/${page.path}.md): `));
      assert.equal(readFileSync(join(dir, `${page.path}.md`), 'utf8'), page.markdown);
      assert.ok(full.includes(page.markdown));
    }
    assert.equal(index.split('\n').filter((line) => line.startsWith('- ')).length, pages.length);
    assert.ok(pages.some((p) => p.path === 'agents'));
    assert.ok(pages.some((p) => p.path === 'index'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
