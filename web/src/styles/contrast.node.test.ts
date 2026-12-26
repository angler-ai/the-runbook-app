import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { contrast, deriveThemeVars } from '../theme/colors.ts';

const css = readFileSync(new URL('./tokens.css', import.meta.url), 'utf8');
const blocks = [...css.matchAll(/:root[^{]*\{([^}]+)\}/g)].map((match) =>
  Object.fromEntries(
    [...match[1]!.matchAll(/(--rb-[\w-]+):\s*([^;]+);/g)].map(([, key, value]) => [key!, value!]),
  ),
);

test('the system and explicit dark palettes match', () => {
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks[1], blocks[2]);
});

for (const theme of ['light', 'dark'] as const) {
  const tokens = blocks[theme === 'light' ? 0 : 1]!;
  for (const accent of [undefined, '#FFE066', '#111827']) {
    test(`${theme} contrast with ${accent ?? 'default accent'}`, () => {
      const vars = { ...tokens, ...deriveThemeVars(theme, accent ? { accent } : {}) };
      function check(foreground: string, background: string, min = 4.5) {
        const fg = vars['--rb-' + foreground];
        const bg = vars['--rb-' + background];
        assert.ok(fg && bg, `Missing ${foreground} or ${background}`);
        const ratio = contrast(fg, bg);
        assert.ok(ratio >= min, `${foreground} on ${background} is ${ratio.toFixed(2)}:1`);
      }
      for (const surface of ['bg', 'frame', 'surface', 'surface-raised', 'sidebar', 'hover']) {
        for (const text of [
          'text',
          'text-muted',
          'accent',
          'accent-strong',
          'accent-secondary-text',
          'danger-text',
          'warning-text',
        ]) {
          check('color-' + text, 'color-' + surface);
        }
        check('color-border-input', 'color-' + surface, 3);
      }
      for (const status of [
        'queued',
        'running',
        'waiting',
        'paused',
        'succeeded',
        'failed',
        'cancelled',
        'skipped',
        'timed-out',
        'expired',
      ]) {
        check('status-' + status + '-fg', 'status-' + status + '-bg');
        for (const surface of ['bg', 'frame', 'surface'])
          check('status-' + status + '-fg', 'color-' + surface);
      }
      check('color-danger-fg', 'color-danger-text');
      for (const fill of ['accent', 'accent-hover', 'danger'])
        check('color-' + fill + '-fg', 'color-' + fill);
      for (const text of ['accent', 'accent-strong', 'text', 'text-muted'])
        check('color-' + text, 'color-accent-subtle');
    });
  }
}
