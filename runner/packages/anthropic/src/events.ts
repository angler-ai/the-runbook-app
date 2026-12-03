// A session's events, without gaps or repeats, across stream drops (design
// §6.1 step 4): on every (re)connect open the SSE stream first, then list the
// history and yield what this reader has not seen, then tail the stream.
// Dedupe is by event ID. The SDK's list takes no `after_id`, so a reconnect
// lists from the last seen session event's `processed_at` (`created_at[gte]`); a
// first connect with `afterId` (reattach) lists everything and skips up to
// and including that ID.
import Anthropic from '@anthropic-ai/sdk';
import type { BetaManagedAgentsSessionEvent } from '@anthropic-ai/sdk/resources/beta/sessions/events';
import { sleep as leaseSleep } from '@runbook/runner-shared/agent/lease';

export type MaEvent = BetaManagedAgentsSessionEvent;

/**
 * Where a session's SDK client comes from. `current` follows the provider's
 * key as the coordinator holds it (re-read within minutes), `refresh` asks for
 * it again now (after a 401: the key was rotated or revoked).
 */
export interface ClientSource {
  current(): Promise<Anthropic>;
  refresh(): Promise<Anthropic>;
}

export const fixedClient = (client: Anthropic): ClientSource => ({ current: async () => client, refresh: async () => client });

export const unauthorized = (error: unknown) => error instanceof Anthropic.APIError && error.status === 401;

export const BACKOFF_MIN_MS = 250;
export const BACKOFF_MAX_MS = 10_000;

/** A failure reading the key again that may pass (the vault or runner-api briefly unavailable), not a refusal. */
function passingRefresh(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status !== 'number' || status >= 500 || status === 408 || status === 429;
}

/**
 * One call with the current client; a 401 refreshes the key once and retries
 * (the request was refused, not run). When the key can't be read again for a
 * passing reason (the vault is unavailable), the refresh is retried with
 * backoff for as long as `signal` allows, rather than failing the call.
 */
export async function withClient<T>(source: ClientSource, call: (client: Anthropic) => Promise<T>, signal?: AbortSignal,
  wait: (ms: number, signal: AbortSignal) => Promise<void> = leaseSleep): Promise<T> {
  try {
    return await call(await source.current());
  } catch (error) {
    if (!unauthorized(error)) throw error;
  }
  for (let backoff = BACKOFF_MIN_MS; ; backoff = Math.min(backoff * 2, BACKOFF_MAX_MS)) {
    let client: Anthropic;
    try {
      client = await source.refresh();
    } catch (error) {
      if (!signal || !passingRefresh(error)) throw error;
      await wait(backoff, signal);
      continue;
    }
    return await call(client);
  }
}

export interface SessionEventsOptions {
  /** Skip events up to and including this one (the persisted `last_event_id`). */
  afterId?: string;
  signal: AbortSignal;
  /** Test seam for the reconnect wait. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Reconnect after this long, so a long stream picks up a rotated key (dedupe makes it seamless). */
  maxConnectionMs?: number;
}

/** 4xx other than timeout, conflict and rate limit: reconnecting won't help. */
function permanent(error: unknown): boolean {
  if (!(error instanceof Anthropic.APIError) || error.status === undefined) return false;
  return error.status >= 400 && error.status < 500 && ![408, 409, 429].includes(error.status);
}

const LIST_PAGE = 1000;
const sent = (event: MaEvent) => event.type.startsWith('user.') || event.type === 'system.message';

export async function* sessionEvents(clients: Anthropic | ClientSource, sessionId: string,
  opts: SessionEventsOptions): AsyncGenerator<MaEvent, void, undefined> {
  const { signal } = opts;
  const source = clients instanceof Anthropic ? fixedClient(clients) : clients;
  let authRetried = false;
  const wait = opts.sleep ?? leaseSleep;
  const seen = new Set<string>();
  let skipThrough = opts.afterId;
  let since: string | undefined;
  let backoff = BACKOFF_MIN_MS;
  const fresh = (event: MaEvent) => {
    if (!event.id || seen.has(event.id)) return false;
    seen.add(event.id);
    // Events we send are stamped when processed, which can be later than agent
    // events streamed after them; only the session's own events move the cursor.
    if (!sent(event) && typeof event.processed_at === 'string') since = event.processed_at;
    backoff = BACKOFF_MIN_MS;
    authRetried = false;
    return true;
  };

  for (;;) {
    signal.throwIfAborted();
    const connection = new AbortController();
    const connectionSignal = AbortSignal.any([signal, connection.signal]);
    let planned = false;
    const lifetime = opts.maxConnectionMs ? setTimeout(() => { planned = true; connection.abort(); }, opts.maxConnectionMs) : undefined;
    lifetime?.unref?.();
    try {
      const client = await source.current();
      // Stream first: it buffers anything emitted while the history is read.
      const stream = await client.beta.sessions.events.stream(sessionId, {},
        { signal: connectionSignal, maxRetries: 0 });
      const history: MaEvent[] = [];
      for await (const event of client.beta.sessions.events.list(sessionId,
        { limit: LIST_PAGE, ...(since && { 'created_at[gte]': since }) },
        { signal: connectionSignal, maxRetries: 0 })) {
        history.push(event);
      }
      if (skipThrough !== undefined) {
        const index = history.findIndex((event) => event.id === skipThrough);
        // Not found: yield everything rather than lose events (dedupe still applies).
        for (const event of history.slice(0, index + 1)) seen.add(event.id);
        skipThrough = undefined;
      }
      for (const event of history) {
        if (fresh(event)) yield event;
      }
      for await (const event of stream) {
        // Live previews are opt-in (we don't) and carry no ID of their own.
        if (event.type === 'event_start' || event.type === 'event_delta') continue;
        if (fresh(event)) yield event;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (unauthorized(error) && !authRetried) {
        // The key was rotated or revoked: reconnect at once with the current one.
        authRetried = true;
        try {
          await source.refresh();
          continue;
        } catch {
          // The key couldn't be read again (the vault is unavailable): back off and reconnect, which
          // reads it once more, rather than end the session. A later 401 may refresh again.
          authRetried = false;
        }
      } else if (permanent(error)) {
        throw error;
      }
    } finally {
      clearTimeout(lifetime);
      connection.abort();
    }
    if (planned) continue;
    await wait(backoff, signal);
    backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  }
}
