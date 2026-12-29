// MCP2: the two stacks the OAuth browser test signs in to, each with sign-in
// on and served on a real loopback port, so a real browser drives the
// authorization server's pages:
//   - native: `runbook-server serve` with its auth child (Node), email codes
//     through the `capture` transport, on an owned rb_test_oauth_* Postgres
//     database (needs DATABASE_URL, a built runbook-server and auth/dist);
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const OWNER = 'owner@example.test';
const repo = fileURLToPath(new URL('../../..', import.meta.url));

export interface OAuthStack {
  origin: string;
  /** The newest sign-in code sent to `email`. */
  code(email: string): Promise<string>;
  stop(): Promise<void>;
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(url: string, child: ChildProcess | null, what: string): Promise<void> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    if (child && child.exitCode !== null) throw new Error(`${what} exited with ${child.exitCode}`);
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`${what} did not come up at ${url}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function poll<T>(
  read: () => Promise<T | undefined> | T | undefined,
  what: string,
): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const found = await read();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export async function startNative(
  options: { web?: boolean } = {},
): Promise<OAuthStack & { restart(): Promise<void> }> {
  const admin = process.env.DATABASE_URL;
  if (!admin)
    throw new Error('the native OAuth stack needs DATABASE_URL (a role that may CREATE DATABASE)');
  const target = process.env.CARGO_TARGET_DIR ?? join(repo, 'target');
  const bin = process.env.RUNBOOK_SERVER_BIN ?? join(target, 'debug', 'runbook-server');
  const authBundle = join(repo, 'auth', 'dist', 'server.mjs');
  const webDir = join(repo, 'web', 'dist');
  const required = [bin, authBundle];
  if (options.web) required.push(join(webDir, 'index.html'));
  for (const file of required) if (!existsSync(file)) throw new Error(`${file} is missing`);
  // An owned database, created and dropped here only.
  const name = `rb_test_oauth_${process.pid}_${randomBytes(3).toString('hex')}`;
  const made = spawnSync('createdb', [`--maintenance-db=${admin}`, name], { encoding: 'utf8' });
  if (made.status !== 0) throw new Error(`createdb ${name}: ${made.stderr}`);
  const url = new URL(admin);
  url.pathname = `/${name}`;
  const database = url.toString();
  const dir = mkdtempSync(join(tmpdir(), 'runbook-oauth-e2e-'));
  const capture = join(dir, 'codes.jsonl');
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    DATABASE_URL: database,
    RUNBOOK_ORIGIN: origin,
    RUNBOOK_LISTEN_ADDR: `127.0.0.1:${port}`,
  };
  const dropDatabase = () => {
    const dropped = spawnSync('dropdb', [
      `--maintenance-db=${admin}`,
      '--force',
      '--if-exists',
      name,
    ]);
    rmSync(dir, { recursive: true, force: true });
    if (dropped.status !== 0) throw new Error(`Could not drop ${name}`);
  };
  const boot = spawnSync(bin, ['bootstrap', '--owner-email', OWNER, '--owner-name', 'Owner'], {
    env,
    encoding: 'utf8',
  });
  if (boot.status !== 0) {
    dropDatabase();
    throw new Error(`bootstrap: ${boot.stderr}`);
  }
  const secrets = {
    RUNBOOK_AUTH_SECRET: randomBytes(24).toString('hex'),
    RUNBOOK_WEBHOOK_SECRET_KEY: randomBytes(32).toString('base64'),
  };
  const launch = () =>
    spawn(bin, ['serve'], {
      env: {
        ...env,
        ...secrets,
        ...(options.web && {
          RUNBOOK_WEB_DIR: webDir,
          RUNBOOK_RUNNER_PRIVATE_NETWORKS: 'true',
        }),
        RUNBOOK_AUTH_METHODS: 'email',
        RUNBOOK_AUTH_ALLOWED_DOMAINS: 'example.test',
        RUNBOOK_AUTH_EMAIL_TRANSPORT: 'capture',
        RUNBOOK_AUTH_CAPTURE_FILE: capture,
        RUNBOOK_AUTH_COMMAND: `${process.execPath} ${authBundle}`,
      },
      stdio: ['ignore', 'ignore', 'inherit'],
      detached: true,
    });
  let server = launch();
  const shutdown = async () => {
    const { pid } = server;
    if (!pid || server.exitCode !== null || server.signalCode !== null) return;
    // Let Core end its open streams, persist partial replies and shut down
    // its auth child. Kill the detached group only if graceful shutdown stalls.
    const closed = once(server, 'exit');
    server.kill('SIGTERM');
    const timeout = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }, 10_000);
    try {
      await closed;
    } finally {
      clearTimeout(timeout);
    }
  };
  const stop = async () => {
    await shutdown();
    dropDatabase();
  };
  try {
    await waitFor(`${origin}/api/auth/ok`, server, 'runbook-server and its auth child');
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    origin,
    async restart() {
      await shutdown();
      server = launch();
      await waitFor(`${origin}/api/auth/ok`, server, 'restarted server');
    },
    code: (email) =>
      poll(() => {
        if (!existsSync(capture)) return undefined;
        const lines = readFileSync(capture, 'utf8').split('\n').filter(Boolean);
        const mine = lines
          .map((l) => JSON.parse(l) as { to: string; code: string })
          .filter((m) => m.to === email);
        return mine.at(-1)?.code;
      }, `a code for ${email}`),
    stop,
  };
}
