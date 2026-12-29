import type { LanguageModelV4CallOptions, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import type { ClaudeEffort } from '../claude-settings.ts';

export const CALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Release IDs travel in a single unescaped gateway path segment.
export const assistantReleaseId = (id: string) => 'rel_assistant_' + id;
export const ASSISTANT_STREAM = '/runner/v1/assistant/stream';
export const ASSISTANT_CHECK = '/runner/v1/assistant/check';
export const ASSISTANT_MAX_BYTES = 8 * 1024 * 1024;
export interface AssistantSelection {
  group_id: string;
  profile_id: string;
}
export interface AssistantModelLimits {
  context_window?: number;
  max_output_tokens?: number;
}
export interface AssistantCheck extends AssistantModelLimits {
  ok: boolean;
  reason?: string;
  provider: string;
  model: string;
  effort?: ClaudeEffort;
}
export interface AssistantRequest extends AssistantSelection {
  call_id: string;
  caps: { org_day_usd: number; org_month_usd: number; user_day_usd: number };
  request: Omit<LanguageModelV4CallOptions, 'abortSignal'>;
}
export interface AssistantDone extends AssistantModelLimits {
  call_id: string;
  provider: string;
  model: string;
  effort?: ClaudeEffort;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cost_usd: number;
  final: boolean;
}
export type AssistantCall = AssistantDone & { status: 'reserved' | 'settled' | 'released' };
export type AssistantError = {
  code: 'assistant.budget_reached' | 'assistant.profile_unavailable' | 'assistant.model_failed' | 'assistant.busy'
    | 'assistant.context_length' | 'assistant.request_invalid' | 'assistant.model_unavailable';
  message: string;
  budget?: string;
};
export type AssistantEvents = { part: LanguageModelV4StreamPart; done: AssistantDone; error: AssistantError };
