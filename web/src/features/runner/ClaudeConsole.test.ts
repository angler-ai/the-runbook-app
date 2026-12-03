import { expect, test } from 'vitest';
import { consoleSessionUrl, consoleTarget } from './ClaudeConsole';

test('console_links_use_the_provider_workspace_never_default', () => {
  expect(consoleTarget({ type: 'anthropic-api' })?.href).toBe('https://platform.claude.com/');
  expect(consoleTarget({ type: 'anthropic-api', workspace_id: 'wrkspc_reports' })?.href).toBe(
    'https://platform.claude.com/workspaces/wrkspc_reports',
  );
  expect(
    consoleSessionUrl({ type: 'anthropic-api', workspace_id: 'wrkspc_reports' }, 'sesn_1'),
  ).toBe('https://platform.claude.com/workspaces/wrkspc_reports/sessions/sesn_1');
  // Without a workspace ID there is no session link (no fallback to "default").
  expect(consoleSessionUrl({ type: 'anthropic-api' }, 'sesn_1')).toBeUndefined();
  // Claude on Google Cloud opens the Claude Console only through the Google Cloud console.
  const google = { type: 'anthropic-google-cloud', project_id: 'p1', workspace_id: 'wrkspc_g' };
  expect(consoleTarget(google)?.href).toContain('console.cloud.google.com');
  expect(consoleSessionUrl(google, 'sesn_2')).toBeUndefined();
  expect(consoleTarget({ type: 'openai-compatible' })).toBeUndefined();
});
