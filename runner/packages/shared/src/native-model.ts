import type { LanguageModelV4Message } from '@ai-sdk/provider';
import { claudeSettings, type ClaudeEffort } from './claude-settings.ts';
import { geminiThinking } from './gemini-settings.ts';

export function nativeModelSettings(
  provider: string | undefined,
  model: string | undefined,
  name: string,
  effort?: ClaudeEffort,
) {
  const { anthropic, modelOptions } = claudeSettings(provider ?? '', model ?? '', name, effort);
  const gemini = provider === 'vertex-gemini' ? geminiThinking(name, effort) : undefined;
  return { anthropic, modelOptions, gemini, effort: modelOptions.effort ?? gemini?.thinkingLevel };
}

const cache = { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } };
const shortCache = { anthropic: { cacheControl: { type: 'ephemeral', ttl: '5m' } } };

export function cachedPrompt(history: LanguageModelV4Message[], tailTtl: '1h' | '5m' = '1h'): LanguageModelV4Message[] {
  // Tools precede system blocks on the wire. Cache that entire stable prefix,
  // excluding any mid-conversation system notes.
  const firstMessage = history.findIndex((message) => message.role !== 'system');
  const prefix = (firstMessage < 0 ? history.length : firstMessage) - 1;
  // The assistant has one more breakpoint for the latest user turn.
  // Every short-lived marker follows the long-lived system prefix.
  const user = tailTtl === '5m' ? history.findLastIndex(message => message.role === 'user') : -1;
  const tail = tailTtl === '5m' ? shortCache : cache;
  const latest = history.findLastIndex((message) => message.role === 'tool');
  const prior = history.findLastIndex((message, i) => i < latest && message.role === 'tool');
  return history.map((message, index) => {
    if (index === prefix) return { ...message, providerOptions: cache };
    if (index === user && message.role === 'user') return { ...message, providerOptions: tail };
    if ((index !== latest && index !== prior) || message.role !== 'tool') return message;
    // Keep the previous breakpoint explicitly, even when a wide turn adds more than 20 blocks.
    return {
      ...message,
      content: message.content.map((part, i) =>
        i === message.content.length - 1 ? { ...part, providerOptions: tail } : part,
      ),
    };
  });
}
