import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client';
import type {
  AssistantSettings,
  Conversation,
  ConversationList,
  SettingsView,
  Turn,
  Usage,
} from './types';

// Keep the shared client (CSRF, session expiry and MFA replay) while the
// generated client doesn't know these paths.
type Options = {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  body?: unknown;
  parseAs?: 'stream';
};
type Request = <T>(path: string, options?: Options) => Promise<{ data: T; response: Response }>;
const client = api as unknown as Record<'GET' | 'PUT' | 'POST' | 'DELETE', Request>;
const segment = (id: string) => {
  if (!id || id === '.' || id === '..') throw new Error('Invalid identifier.');
  return encodeURIComponent(id);
};
const root = (org: string) => '/v1/orgs/' + segment(org) + '/assistant';
const conversations = (org: string) => root(org) + '/conversations';
const conversation = (org: string, id: string) => conversations(org) + '/' + segment(id);
export const settingsKey = (org: string) => ['assistant', org, 'settings'];
export const listKey = (org: string) => ['assistant', org, 'conversations'];
export function useSettings(org: string) {
  return useQuery({
    queryKey: settingsKey(org),
    retry: false,
    refetchInterval: 60_000,
    queryFn: async ({ signal }) => {
      const { data, response } = await client.GET<SettingsView>(root(org), { signal });
      return { settings: data, etag: response.headers.get('etag') };
    },
  });
}
export function saveSettings(org: string, body: AssistantSettings, etag: string) {
  return client.PUT(root(org), { body, headers: { 'If-Match': etag } });
}
export async function usage(org: string, from: string, to: string, signal: AbortSignal) {
  return (
    await client.GET<Usage>(root(org) + '/usage?' + new URLSearchParams({ from, to }), { signal })
  ).data;
}
export async function list(org: string, signal: AbortSignal) {
  return (await client.GET<ConversationList>(conversations(org), { signal })).data.items;
}
export async function load(org: string, id: string, signal: AbortSignal) {
  return (await client.GET<Conversation>(conversation(org, id), { signal })).data;
}
export async function create(org: string, signal: AbortSignal) {
  return (await client.POST<Conversation>(conversations(org), { signal })).data;
}
export function remove(org: string, id: string) {
  return client.DELETE(conversation(org, id));
}
export function stop(org: string, id: string) {
  return client.POST(conversation(org, id) + '/stop');
}
export async function start(org: string, id: string, turn: Turn, signal: AbortSignal) {
  const action = 'actionId' in turn;
  const path =
    conversation(org, id) + (action ? '/actions/' + segment(turn.actionId) : '/messages');
  const { data } = await client.POST<ReadableStream<Uint8Array>>(path, {
    signal,
    parseAs: 'stream',
    headers: { Accept: 'text/event-stream' },
    body: action ? { decision: turn.decision } : turn,
  });
  return data;
}
