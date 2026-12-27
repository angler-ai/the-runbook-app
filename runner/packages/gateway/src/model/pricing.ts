export interface ModelPricing {
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  cacheReadUsdPerMillion?: number;
  cacheWriteUsdPerMillion?: number;
  longContext?: { aboveInputTokens: number; multiplier: number };
}

export interface ModelRequest {
  prompt: string;
  max_tokens: number;
  messages?: { role: 'system' | 'user' | 'assistant'; content: string }[];
}

export function priceMultiplier(profile: ModelPricing, input: number): number {
  return profile.longContext && input > profile.longContext.aboveInputTokens ? profile.longContext.multiplier : 1;
}

export function modelCost(profile: ModelPricing, input: number, output: number, read = 0, write = 0): number {
  const fresh = Math.max(0, input - read - write);
  return priceMultiplier(profile, input) * (fresh * profile.inputUsdPerMillion +
    read * (profile.cacheReadUsdPerMillion ?? profile.inputUsdPerMillion) +
    write * (profile.cacheWriteUsdPerMillion ?? profile.inputUsdPerMillion) +
    output * profile.outputUsdPerMillion) / 1_000_000;
}

/**
 * ASCII characters per token assumed when estimating a prompt. Claude and
 * Gemini tokenizers average about 3.5 to 4 for English and about 3 for JSON
 * and code; the worker sizes its task budget with the same ratio.
 */
export const ASCII_CHARS_PER_TOKEN = 3;

/**
 * A conservative token count for text: every ASCII_CHARS_PER_TOKEN ASCII
 * characters count as one token, and every UTF-8 byte of anything else counts
 * as a token of its own, which bounds byte-level fallback for dense scripts.
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 0x80) ascii++;
  return Math.ceil(ascii / ASCII_CHARS_PER_TOKEN) + Buffer.byteLength(text, 'utf8') - ascii;
}

// Only protects other callers while this one's measured usage is unknown.
// Count byte fallback, provider framing, the highest cache rate and tier.
export function concurrentUpper(profile: ModelPricing, input: unknown, output: number) {
  const tokens = Buffer.byteLength(JSON.stringify(input)) + 1024;
  const rate = Math.max(profile.inputUsdPerMillion, profile.cacheReadUsdPerMillion ?? 0, profile.cacheWriteUsdPerMillion ?? 0);
  return Math.max(1, profile.longContext?.multiplier ?? 1) * (tokens * rate + output * profile.outputUsdPerMillion) / 1_000_000;
}

export function estimateWorstCase(profile: ModelPricing, request: ModelRequest): number {
  // Allow room for framing and provider overhead. A Claude prompt is marked
  // for caching, so its input may all be written at the cache-write rate.
  const inputUsdPerMillion = Math.max(profile.inputUsdPerMillion, profile.cacheReadUsdPerMillion ?? 0, profile.cacheWriteUsdPerMillion ?? 0);
  const tokens = estimateTokens(request.messages ? JSON.stringify(request.messages) : request.prompt) + 1024;
  return modelCost({ ...profile, inputUsdPerMillion }, tokens, request.max_tokens);
}
