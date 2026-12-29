// Build only the app. No web shell, external chunks, source maps or dev URLs.
import { build } from 'vite';
import { readFileSync, writeFileSync } from 'node:fs';
const target = new URL('../../crates/runbook-mcp/resources/graph.html', import.meta.url);
const output = await build({
  configFile: false,
  publicDir: false,
  logLevel: 'error',
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    write: false,
    lib: { entry: 'src/mcp-graph/main.tsx', formats: ['iife'], name: 'RunbookGraph' },
    minify: true,
    cssMinify: true,
  },
});
if (!Array.isArray(output) || !output[0] || output.length !== 1)
  throw new Error('Expected one build');
const files = output[0].output;
const js = files.find((f) => f.type === 'chunk');
const css = files.find((f) => f.type === 'asset' && f.fileName.endsWith('.css'));
if (files.length !== 2 || !js || css?.type !== 'asset') throw new Error('Expected only JS and CSS');
const html = `<!doctype html>
<html lang="en" data-origin="__RUNBOOK_ORIGIN__"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Runbook graph</title>
<style>${css.source}</style></head>
<body><main></main><script>${js.code.replace(/<\/script/gi, '<\\/script')}</script></body></html>
`;
const size = Buffer.byteLength(html);
if (size + 268 > 700000) throw new Error('Runbook graph exceeds 700 KB');
if (process.argv.includes('--check')) {
  if (readFileSync(target, 'utf8') !== html)
    throw new Error('Run npm run graph:gen and commit the updated graph.html');
} else writeFileSync(target, html);
console.log(`Runbook graph: ${size} bytes`);
