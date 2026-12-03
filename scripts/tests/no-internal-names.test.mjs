// Runbook is public code: no company or customer names in the runner's, the
// core's (crates/), the web app's, the docs site's or the deployment files'
// sources, tests or docs. Allowed: the angler-ai/ path of the repository and
// image (their publishing location), the publisher's name where a manifest
// names it, and the web app's comments about its brand colors.
// Here (node --test scripts/tests/, run by scripts/check.sh) so the main CI
// workflow runs it on every pull request, whatever paths it changes.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const roots = ['runner', 'crates', 'web', 'site', 'deploy'];
// Built from parts so this file doesn't match itself. Not inside a longer word
// (wrangler, triangle…), except the company's domain.
const company = ['ang', 'ler'].join('');
const internalName = new RegExp(`(?<![a-z])${company}(?!-ai/)|get${company}`, 'i');
const skip = new Set(['node_modules', 'dist', 'wasm', 'target', '.turbo', 'eval-results']);
// Generated or vendored, not ours: the docs site's API reference bundle.
const skipPaths = new Set([join('site', 'public', 'api')]);
// The web app's palette is the company's: comments may say so.
const brandComment = /(\/\/|\/\*|\{\/\*|^\s+[A-Z][a-z]+:).*\b(colou?rs?|palette|gradient|hover|surfaces)\b/i;
const brandFiles = /^web\/(src|scripts)\//;
// The Claude Code plugin's manifest names its publisher.
const publisher = new RegExp(`^crates/runbook-cli/tests/skill\\.rs:.*\\["author"\\]\\["name"\\], "${company} AI"`, 'i');

function files(dir) {
  return readdirSync(join(repository, dir)).flatMap((name) => {
    const path = join(dir, name);
    if (skip.has(name) || name.startsWith('.') || skipPaths.has(path)) return [];
    if (statSync(join(repository, path)).isDirectory()) return files(path);
    return /\.(ts|tsx|mjs|cjs|js|json|md|mdx|sql|sh|ya?ml|rs|css|toml|tf|tfvars|html|astro)$/.test(name) &&
      !name.endsWith('package-lock.json') ? [path] : [];
  });
}

test('sources name no company projects', () => {
  const found = roots.flatMap(files).flatMap((path) =>
    readFileSync(join(repository, path), 'utf8')
      .split('\n')
      .flatMap((line, index) => {
        if (!internalName.test(line)) return [];
        const at = `${path.split('\\').join('/')}:${index + 1}`;
        if (brandFiles.test(at) && brandComment.test(line)) return [];
        if (publisher.test(`${at}:${line}`)) return [];
        return [at];
      }),
  );
  assert.deepEqual(found, []);
});
