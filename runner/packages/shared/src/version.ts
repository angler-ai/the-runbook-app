import { createRequire } from 'node:module';

/**
 * The runner release, from the package version (the runner packages share one
 * version, kept in step by the release script). `src/version.ts` and
 * `dist/version.js` are both one level below the package, so `../package.json`
 * is this package's manifest in development and in the image.
 */
export const RUNNER_VERSION: string =
  (createRequire(import.meta.url)('../package.json') as { version: string }).version;
