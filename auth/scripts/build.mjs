// Bundles the PostgreSQL sign-in child as a Node/Bun module.
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
await build({
  absWorkingDir: root,
  bundle: true,
  format: 'esm',
  logLevel: 'warning',
  legalComments: 'none',
  entryPoints: ['src/server.ts'],
  outfile: 'dist/server.mjs',
  platform: 'node',
  target: 'node22',
  // nodemailer is CommonJS and calls require(); give the ESM bundle one.
  banner: { js: "import { createRequire as __runbookCreateRequire } from 'node:module'; const require = __runbookCreateRequire(import.meta.url);" },
});
