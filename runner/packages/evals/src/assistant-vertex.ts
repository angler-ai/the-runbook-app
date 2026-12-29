import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';

export async function accessToken(env: NodeJS.ProcessEnv) {
  const command = env.ASSISTANT_EVAL_TOKEN_COMMAND;
  if (!command) return (await readFile(env.ASSISTANT_EVAL_TOKEN_FILE!, 'utf8')).trim();
  const { PATH, HOME, CLOUDSDK_CONFIG } = env;
  const { stdout } = await promisify(execFile)(command, [], {
    env: { PATH, HOME, CLOUDSDK_CONFIG }, timeout: 30_000, maxBuffer: 16_384,
  });
  return stdout.trim();
}

export function reportErrors(callId: string, fetcher: typeof fetch, log = (line: string) => process.stderr.write(line)): typeof fetch {
  return async (url, init) => {
    const response = await fetcher(url, init);
    if (!response.ok) {
      // Only inspect the bounded response. Never log the body, headers or message.
      const body = await response.clone().json().catch(() => null) as
        { error?: { type?: unknown; status?: unknown } } | null;
      const type = body?.error?.type ?? body?.error?.status;
      const code = typeof type === 'string' && /^[a-z_]{1,64}$/i.test(type) ? type : 'unknown';
      log(['Provider', callId, response.status, code].join(' ') + '\n');
    }
    return response;
  };
}
