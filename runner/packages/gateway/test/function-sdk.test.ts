import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test, vi } from 'vitest';
import { sourceExecution, sourceExecutionReport } from '../../../bin/function/runbook-http.mjs';

test('Python and TypeScript SDKs read only explicit source views over the trusted socket', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rb-sdk-'));
  const path = join(directory, 'sdk.sock');
  const seen: unknown[] = [];
  const report = Buffer.from('{"status":"failed","message":"✓"}');
  const split = report.indexOf(Buffer.from('✓')) + 1;
  const server = http.createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/source_execution') {
      response.writeHead(403).end();
      return;
    }
    const data: Buffer[] = [];
    for await (const chunk of request) data.push(chunk as Buffer);
    const input = JSON.parse(Buffer.concat(data).toString()) as { action: string; continuation?: string };
    seen.push(input);
    const page = input.action === 'detail' ? { data_base64: Buffer.from('{"steps":[]}').toString('base64') } :
      input.continuation === 'next' ? { data_base64: report.subarray(split).toString('base64') } :
        { data_base64: report.subarray(0, split).toString('base64'), continuation: 'next' };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(page));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  vi.stubEnv('RUNBOOK_FUNCTION_SOCKET', path);
  try {
    expect(await sourceExecution()).toEqual({ steps: [] });
    expect(await sourceExecutionReport()).toEqual({ status: 'failed', message: '✓' });
    const python = await promisify(execFile)('python3', ['-B', '-c', [
      'import json, runbook_http',
      'print(json.dumps([runbook_http.source_execution(), runbook_http.source_execution_report()]))',
    ].join('\n')], { env: { ...process.env, PYTHONPATH: fileURLToPath(new URL('../../../bin/function', import.meta.url)) } });
    expect(JSON.parse(python.stdout)).toEqual([{ steps: [] }, { status: 'failed', message: '✓' }]);
    const calls = [{ action: 'detail' }, { action: 'report' }, { action: 'report', continuation: 'next' }];
    expect(seen).toEqual([...calls, ...calls]);
  } finally {
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});
