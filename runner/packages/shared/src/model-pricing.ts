import type { ClaudeEffort } from './claude-settings.ts';
import type { VertexBinding } from './vertex-binding.ts';

// Default Claude API cache and long-context rates. Configured provider rates take precedence.
export function modelCachePricing(provider: string, id: string, input: number, read?: number, write?: number) {
  const anthropic = provider === 'anthropic' || provider === 'vertex';
  if (provider === 'vertex' || provider === 'vertex-gemini') id = id.slice(id.lastIndexOf('/') + 1).replace(/@\d{8}$/, '');
  // Opus and Sonnet 5.5 and 5.6 read cache at 0.05x input ($0.20 and $0.10 per
  // million), on the Claude API and Vertex alike.
  const readMultiplier = provider === 'vertex-gemini' && id === 'gemini-4-hydrogen' ? 0.05 : !anthropic ? 1 : /^claude-(?:opus-5-[56]|sonnet-5-[56])(?:-|@|$)/.test(id) ? 0.05 :
    /^claude-(?:fable|mythos)-5-[12](?:-|$)/.test(id) ? 0.025 : 0.1;
  return {
    cacheReadUsdPerMillion: read ?? input * readMultiplier,
    cacheWriteUsdPerMillion: write ?? input * (anthropic ? 2 : 1),
    longContext: anthropic && /^claude-haiku-5-5(?:-|$)/.test(id)
      ? { aboveInputTokens: 100_000, multiplier: 5 } : undefined,
  };
}

export interface ProfileRow {
  id: string;
  name: string;
  model: string;
  options: { max_output_tokens?: unknown; max_response_bytes?: number; effort?: ClaudeEffort };
  sharing: unknown;
  provider_sharing: unknown;
  type: 'anthropic' | 'vertex' | 'vertex-gemini' | 'openai-compatible' | 'bedrock';
  endpoint: string;
  verification: string;
  credential_id: string | null;
  attached_binding_id: string | null;
  auth: string;
  project_id: string | null;
  region: string | null;
  models: { id?: unknown; input_usd_per_million?: unknown; output_usd_per_million?: unknown; cached_usd_per_million?: number; cache_write_usd_per_million?: number }[];
}

export function pricedProfile(row: ProfileRow, credentialId: string, binding: VertexBinding | undefined,
  maxTokens: number, claimLimit?: number | null) {
  const multiplier = binding && binding.region !== 'global' ? 1.1 : 1;
  const prices = (item: ProfileRow['models'][number]) => {
    const input = Number(item.input_usd_per_million) * multiplier;
    return { inputUsdPerMillion: input, outputUsdPerMillion: Number(item.output_usd_per_million) * multiplier,
      ...modelCachePricing(row.type, String(item.id), input,
        item.cached_usd_per_million === undefined ? undefined : item.cached_usd_per_million * multiplier,
        item.cache_write_usd_per_million === undefined ? undefined : item.cache_write_usd_per_million * multiplier) };
  };
  const model = Array.isArray(row.models) ? row.models.find((item) => item.id === row.model) : undefined;
  const limit = row.options.max_output_tokens ?? maxTokens;
  if (!model || typeof model.input_usd_per_million !== 'number' ||
      typeof model.output_usd_per_million !== 'number' ||
      !Number.isFinite(model.input_usd_per_million) || model.input_usd_per_million < 0 ||
      !Number.isFinite(model.output_usd_per_million) || model.output_usd_per_million < 0 ||
      typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0 ||
      !Number.isSafeInteger(maxTokens) || maxTokens <= 0) return undefined;
  return { id: row.id, verification: row.verification, name: row.name, effort: row.options.effort, credentialId,
    provider: row.type, model: row.model, endpoint: row.endpoint, ...(binding && { vertexBinding: binding }),
    ...prices(model),
    servedPrices: row.models.filter((item) => typeof item.id === 'string' &&
      typeof item.input_usd_per_million === 'number' && typeof item.output_usd_per_million === 'number').map((item) => ({
      model: String(item.id), ...prices(item),
    })),
    ...(Number.isSafeInteger(row.options.max_response_bytes) && row.options.max_response_bytes! > 0 &&
      { maxResponseBytes: row.options.max_response_bytes }),
    maxOutputTokens: Math.min(limit, maxTokens, claimLimit ?? Infinity) };
}

// Keep model recognition provider-specific. A compatible endpoint can use
// the same name with different limits. Never expose an unbounded sentinel.
export function modelLimits(provider: string, model: string, profileLimit?: number) {
  const vertex = provider === 'vertex' || provider === 'vertex-gemini';
  const name = (vertex ? model.slice(model.lastIndexOf('/') + 1) : model).replace(/(?:@|-)\d{8}$/, '');
  let window: number | undefined;
  let output: number | undefined;
  if (provider === 'anthropic' || provider === 'vertex') {
    if (/^claude-(?:(?:fable|mythos)-5(?:-[12])?|opus-5(?:-[56])?|sonnet-5(?:-[56])?|haiku-5-5|opus-4-[678]|sonnet-4-6)$/.test(name)) {
      window = 1_000_000;
      output = 128_000;
    } else if (/^claude-(?:haiku|sonnet|opus)-4-5$/.test(name)) {
      window = 200_000;
      output = 64_000;
    } else if (/^claude-3-5-(?:sonnet|haiku)$/.test(name)) {
      window = 200_000;
      output = 8192;
    }
  } else if (provider === 'vertex-gemini' && /^gemini-(?:2\.5-(?:flash|pro)|4-hydrogen)$/.test(name)) {
    window = 1_048_576;
    output = 65_536;
  }
  if (profileLimit && profileLimit < Number.MAX_SAFE_INTEGER) output = Math.min(profileLimit, output ?? Infinity);
  return { ...(window && { context_window: window }), ...(output && { max_output_tokens: output }) };
}
