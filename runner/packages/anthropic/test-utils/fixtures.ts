import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface FixtureEvent {
  id?: string;
  type?: string;
  [key: string]: unknown;
}

const ID_VALUE = /\b(agent|env|sesn|session|sevt|sthr|work|req|vlt|vcrd|file|skill|mem|memver|depl|drun|wrkspc)_[A-Za-z0-9][A-Za-z0-9_-]*/g;
const PLACEHOLDER = /^(agent|env|sesn|session|sevt|sthr|work|req|vlt|vcrd|file|skill|mem|memver|depl|drun|wrkspc)_(\d{4})$/;
const SECRET_VALUE = /\bsk-ant-[A-Za-z0-9_-]+/g;

function isSensitiveKey(rawKey: string): boolean {
  const key = rawKey.toLowerCase().replaceAll('-', '_');
  return key === 'secret' || key.endsWith('_secret') || key === 'secrets' || key.endsWith('_secrets')
    || key === 'token' || key.endsWith('_token')
    || key === 'api_key' || key.endsWith('_api_key') || key === 'apikey'
    || key === 'environment_key' || key.endsWith('_environment_key')
    || key === 'authorization'
    || key === 'password' || key.endsWith('_password')
    || key === 'private_key' || key.endsWith('_private_key')
    || key === 'credential' || key.endsWith('_credential') || key === 'credentials' || key.endsWith('_credentials');
}

interface Scrubber {
  placeholders: Map<string, string>;
  counters: Map<string, number>;
}

function createScrubber(): Scrubber {
  return { placeholders: new Map(), counters: new Map() };
}

function placeholderFor(state: Scrubber, raw: string): string {
  const existing = state.placeholders.get(raw);
  if (existing) return existing;
  const placeholder = PLACEHOLDER.exec(raw);
  if (placeholder) {
    // Already a stable placeholder: keep it, and keep later assignments clear.
    const prefix = placeholder[1]!;
    state.counters.set(prefix, Math.max(state.counters.get(prefix) ?? 0, Number(placeholder[2])));
    state.placeholders.set(raw, raw);
    return raw;
  }
  const prefix = raw.slice(0, raw.indexOf('_'));
  const next = (state.counters.get(prefix) ?? 0) + 1;
  state.counters.set(prefix, next);
  const value = `${prefix}_${String(next).padStart(4, '0')}`;
  state.placeholders.set(raw, value);
  return value;
}

function walk(state: Scrubber, value: unknown, key?: string): unknown {
  if (key !== undefined && isSensitiveKey(key)) return undefined;
  if (typeof value === 'string') {
    return value.replace(SECRET_VALUE, '[redacted]').replace(ID_VALUE, (raw) => placeholderFor(state, raw));
  }
  if (Array.isArray(value)) return value.map((item) => walk(state, item));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      const scrubbed = walk(state, childValue, childKey);
      if (scrubbed !== undefined) out[childKey] = scrubbed;
    }
    return out;
  }
  return value;
}

/** Scrub one event for fixture storage: stable ID placeholders, no secrets. */
export function scrub(event: FixtureEvent): FixtureEvent {
  return walk(createScrubber(), event) as FixtureEvent;
}

/** Scrub a batch with shared placeholders, so cross-event references match. */
export function scrubEvents(events: FixtureEvent[]): FixtureEvent[] {
  const state = createScrubber();
  return events.map((event) => walk(state, event) as FixtureEvent);
}

function fixtureCandidates(platform: string, name: string): string[] {
  const file = /\.(jsonl|json)$/.test(name) ? name : `${name}.jsonl`;
  const relative = `../test/fixtures/${platform}/${file}`;
  const candidates = [fileURLToPath(new URL(relative, import.meta.url))];
  candidates.push(`${process.cwd()}/packages/anthropic/test/fixtures/${platform}/${file}`);
  if (name.startsWith('/')) candidates.unshift(name);
  return candidates;
}

/** Load a scrubbed JSONL (or JSON array) fixture recorded from the real API. */
export function loadFixture(platform: string, name: string): FixtureEvent[] {
  const candidates = fixtureCandidates(platform, name);
  const path = candidates.find((candidate) => existsSync(candidate));
  if (!path) throw new Error(`Fixture not found: ${platform}/${name} (looked in ${candidates.join(', ')})`);
  const text = readFileSync(path, 'utf8').trim();
  if (!text) return [];
  const parsed: unknown[] = text.startsWith('[')
    ? (JSON.parse(text) as unknown[])
    : text.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as unknown);
  return scrubEvents(parsed as FixtureEvent[]);
}
