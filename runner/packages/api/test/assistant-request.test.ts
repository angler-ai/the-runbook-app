import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { Config } from '@runbook/runner-shared/config';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { ASSISTANT_STREAM } from '@runbook/runner-shared/contracts/assistant';
import { assistantRequest } from '../src/resources/assistant.ts';
import * as ledger from '../src/ledger/assistant.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function start(gateway: Response) {
  const body = { call_id: randomUUID(), group_id: 'group', profile_id: 'profile', request: {} };
  const claims = {
    org_id: 'org',
    user_id: 'user',
    org_role: 'member',
    principal: 'human',
    scopes: ['runner:read'],
    htu: ASSISTANT_STREAM,
    htm: 'POST',
  } as UserAssertionClaims;
  const query = vi.fn().mockResolvedValue({ rowCount: 1 });
  vi.spyOn(ledger, 'beginCall').mockResolvedValue();
  const peer = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(gateway)
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', peer);
  const config = {
    orgId: 'org',
    urls: { gateway: 'http://gateway', vault: 'http://vault' },
    outboundTokens: { gateway: 'gateway', vault: 'vault' },
  } as unknown as Config;
  const response = await assistantRequest({ query } as unknown as pg.Pool, config, {
    body,
    claims,
    method: 'POST',
    target: ASSISTANT_STREAM,
    assertion: { token: 'signed', rawBody: Buffer.from(JSON.stringify(body)) },
  });
  expect(response.body).toBeInstanceOf(ReadableStream);
  const cleanup = () => {
    expect(query).toHaveBeenCalledWith(expect.stringContaining('SET closed=true'), [body.call_id]);
    expect(peer).toHaveBeenCalledTimes(3);
    expect(peer).toHaveBeenLastCalledWith(
      'http://vault/internal/assistant/' + body.call_id,
      expect.objectContaining({ method: 'DELETE' }),
    );
  };
  return { stream: response.body as ReadableStream<Uint8Array>, cleanup };
}

it('inserts heartbeats only between SSE frames, even across split UTF-8 and delimiters', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const { stream, cleanup } = await start(
    new Response(
      new ReadableStream({
        start(controller) {
          source = controller;
        },
      }),
    ),
  );
  const part = 'event: part\ndata: {"delta":"résumé"}\n\n';
  const done = 'event: done\ndata: {"final":true}\n\n';
  const bytes = Buffer.from(part);
  const split = bytes.indexOf('é') + 1;
  const result = new Response(stream).text();
  source.enqueue(bytes.subarray(0, split));
  await vi.advanceTimersByTimeAsync(8000);
  source.enqueue(bytes.subarray(split, -1));
  await vi.advanceTimersByTimeAsync(8000);
  source.enqueue(Buffer.from('\n' + done + part));
  source.close();
  expect(await result).toBe(': keep-alive\n\n'.repeat(2) + part + done);
  cleanup();
  expect(vi.getTimerCount()).toBe(0);
});

it('maps a 402 to the limiting budget and cleans up', async () => {
  const { stream, cleanup } = await start(Response.json({ level: 'assistant_user', period: 'day' }, { status: 402 }));
  const text = await new Response(stream).text();
  expect(JSON.parse(text.split('event: error\ndata: ')[1]!)).toMatchObject({
    code: 'assistant.budget_reached',
    budget: 'assistant_user:day',
  });
  cleanup();
});

it('discards an incomplete frame and reports a failed stream before cleanup', async () => {
  const { stream, cleanup } = await start(new Response('event: part\ndata: {"delta":"unfinished'));
  const text = await new Response(stream).text();
  expect(text).toContain('assistant.model_failed');
  expect(text).not.toContain('unfinished');
  cleanup();
});
