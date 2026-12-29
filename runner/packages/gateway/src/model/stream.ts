import { modelLimits } from '@runbook/runner-shared/model-pricing';
import { assistantFailure, rejectionFields } from './assistant-error.ts';
import type { AssistantDone } from '@runbook/runner-shared/contracts/assistant';
import { identifier, inSpan } from '@runbook/runner-shared/telemetry';
import { definitiveProviderRejection, type CacheCreation, type UsageObserver } from './stream-fetch.ts';
import type { LanguageModelV4CallOptions, LanguageModelV4StreamPart, LanguageModelV4Usage } from '@ai-sdk/provider';
import { setTimeout as delay } from 'node:timers/promises';
import { releasedForms } from '@runbook/runner-shared/redact';
import { createLogger } from '@runbook/runner-shared/log';
import { HttpError } from '@runbook/runner-shared/http';
import { budgetScope, type ReserveRefused, type ReserveRequest, type ReserveResponse, type SettleRequest } from '@runbook/runner-shared/contracts/internal';
import type { ModelProfile } from './endpoint.ts';
import { concurrentUpper, ASCII_CHARS_PER_TOKEN, estimateTokens, priceMultiplier, type ModelPricing } from './pricing.ts';
import { TURN_BYTES } from '@runbook/runner-shared/agent/native-results';

export type StreamInput = {
  capability: string;
  profile: string;
  endgame?: boolean;
  attemptLimit?: number;
  request: Omit<LanguageModelV4CallOptions, 'abortSignal'>;
};

const log = createLogger('gateway', { component: 'model' });

const anthropicOptions = new Set([
  'thinking', 'effort', 'taskBudget', 'fallbacks', 'contextManagement', 'cacheControl',
  'anthropicBeta', 'sendReasoning', 'disableParallelToolUse',
]);
const anthropicBetas = new Set([
  'context-management-2025-06-27', 'task-budgets-2026-03-13', 'thinking-display-updates-2026-08-18',
  'server-side-fallback-2026-07-01', 'mid-conversation-system-2026-04-07',
]);

function denied(): never {
  throw new HttpError(400, 'model.option_denied', 'model option is not allowed');
}

export function validateCall(profile: ModelProfile, call: StreamInput['request']) {
  if (!call || !Array.isArray(call.prompt) || !call.prompt.length ||
      !Number.isSafeInteger(call.maxOutputTokens) || call.maxOutputTokens! < 1 ||
      Object.keys(call).some((key) => ![
        'prompt', 'maxOutputTokens', 'tools', 'toolChoice', 'providerOptions',
        'temperature', 'topP', 'topK', 'frequencyPenalty', 'presencePenalty', 'stopSequences', 'seed',
      ].includes(key))) denied();
  if (call.tools !== undefined && (!Array.isArray(call.tools) ||
      call.tools.some((tool) => !tool || tool.type !== 'function'))) denied();
  if (call.toolChoice && !['auto', 'none', 'required', 'tool'].includes(call.toolChoice.type)) denied();
  const requiresThinking = (model: string) => /(?:^|\/)claude-(?:opus|sonnet)-5-6(?:[-@]\d{8})?$/.test(model);
  const fallbackModels = call.providerOptions?.anthropic?.fallbacks;
  if ((profile.provider === 'anthropic' || profile.provider === 'vertex') &&
      (requiresThinking(profile.model) || (Array.isArray(fallbackModels) &&
        fallbackModels.some(entry => entry && typeof entry === 'object' && 'model' in entry &&
          typeof entry.model === 'string' && requiresThinking(entry.model))))) {
    const thinking = call.providerOptions?.anthropic?.thinking;
    if (call.toolChoice?.type === 'required' || call.toolChoice?.type === 'tool' ||
        (thinking !== undefined && (!thinking || typeof thinking !== 'object' ||
          !('type' in thinking) || thinking.type !== 'adaptive'))) denied();
  }
  const inspect = (options: LanguageModelV4CallOptions['providerOptions'], allowed: ReadonlySet<string>, part = false) => {
    if (!options) return;
    for (const [name, values] of Object.entries(options)) {
      if (profile.provider === 'vertex-gemini' && (name === 'googleVertex' || name === 'vertex')) {
        if (!values || typeof values !== 'object' || Array.isArray(values)) denied();
        const keys = Object.keys(values);
        if (part && keys.length === 1 && typeof values.thoughtSignature === 'string') continue;
        const config = values.thinkingConfig as Record<string, unknown> | undefined;
        if (!part && allowed === anthropicOptions && keys.length === 1 && config && typeof config === 'object' &&
            !Array.isArray(config) && Object.keys(config).every((key) => key === 'thinkingLevel' || key === 'includeThoughts') &&
            ['low', 'medium', 'high', 'xhigh'].some((level) => level === config.thinkingLevel) &&
            (config.includeThoughts === undefined || typeof config.includeThoughts === 'boolean')) continue;
        denied();
      }
      if (part && profile.provider === 'openai-compatible' && (name === 'runbook' || name === 'google') &&
          values && typeof values === 'object' && Object.keys(values).length === 1 &&
          typeof values.thoughtSignature === 'string') continue;
      if ((profile.provider !== 'anthropic' && profile.provider !== 'vertex') || name !== 'anthropic' || !values || typeof values !== 'object' || Array.isArray(values) ||
          Object.keys(values).some((key) => !allowed.has(key))) denied();
      const betas = values.anthropicBeta;
      if (betas !== undefined && (!Array.isArray(betas) ||
          betas.some((beta) => typeof beta !== 'string' || !anthropicBetas.has(beta)))) denied();
      const fallbacks = values.fallbacks;
      if (fallbacks !== undefined && (profile.provider === 'vertex' || !Array.isArray(fallbacks) || !fallbacks.length ||
        fallbacks.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry) ||
          Object.keys(entry).some((key) => key !== 'model') ||
          !profile.servedPrices?.some((price) => price.model === entry.model)))) denied();
    }
  };
  if (profile.provider === 'vertex-gemini' && (call.frequencyPenalty !== undefined || call.presencePenalty !== undefined)) denied();
  inspect(call.providerOptions, anthropicOptions);
  for (const message of call.prompt) {
    if (!message || !['system', 'user', 'assistant', 'tool'].includes(message.role) ||
        (message.role === 'system' ? typeof message.content !== 'string' : !Array.isArray(message.content))) denied();
    inspect(message.providerOptions, new Set(['cacheControl']));
    if (typeof message.content === 'string') continue;
    for (const part of message.content) {
      if (!part || typeof part !== 'object' || ('providerExecuted' in part && part.providerExecuted)) denied();
      if (part.type === 'tool-result') {
        if (!['text', 'json', 'error-text', 'error-json'].includes(part.output?.type)) denied();
        if ('providerOptions' in part.output) inspect(part.output.providerOptions, new Set(['cacheControl']));
      }
      // The original signed reasoning block must round-trip intact.
      inspect(part.providerOptions, new Set(['cacheControl', 'signature', 'redactedData', 'blockBinding', 'encryptedContent', 'caller', 'toolsetName', 'citations']), true);
      if (part.type === 'file' || part.type === 'reasoning-file' || part.type === 'custom') denied();
    }
  }
  for (const tool of call.tools ?? []) if (tool.type === 'function') inspect(tool.providerOptions, new Set(['cacheControl']));
}

function inputCost(price: ModelPricing, fresh: number, read: number, write: number) {
  return (fresh * price.inputUsdPerMillion + read * (price.cacheReadUsdPerMillion ?? price.inputUsdPerMillion) +
    write * (price.cacheWriteUsdPerMillion ?? price.inputUsdPerMillion)) / 1_000_000;
}

// The provider form has a single cache write rate. The Sonnet preset
// stores the five-minute rate. Other configured rates refer to one hour.
const shortRate = (price: ModelPricing) => price.inputUsdPerMillion * 1.25;

function assistantPrice<T extends ModelPricing>(price: T, reserve = false) {
  const write = price.cacheWriteUsdPerMillion;
  const hour = write === undefined || write === shortRate(price) ? price.inputUsdPerMillion * 2 : write;
  return { ...price, cacheWriteUsdPerMillion: reserve ? Math.max(hour, shortRate(price)) : hour };
}

// message_start and message_delta are cumulative. Only trust a split
// that accounts for every cache write in the final usage report.
function assistantWrites(call: Call, price: ModelPricing, writes: number, split?: CacheCreation) {
  if (!writes) return { shortWrites: 0 };
  if (split) {
    const { ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long } = split;
    if (Number.isSafeInteger(short) && Number.isSafeInteger(long) && short >= 0 && long >= 0 && short + long === writes)
      return { shortWrites: short };
  }
  if (call.prompt[0]?.role !== 'system') return { shortWrites: writes };
  if (!call.prompt.some(m => m.role === 'user' || m.role === 'tool')) return { shortWrites: 0 };
  // Mixed request with no reliable breakdown. Hold at the dearer rate.
  return { shortWrites: shortRate(price) > (price.cacheWriteUsdPerMillion ?? 0) ? writes : 0, missingSplit: true };
}

export function usageCost(price: ModelPricing, usage: LanguageModelV4Usage, shortWrites = 0) {
  const { total = 0, cacheRead = 0, cacheWrite = 0 } = usage.inputTokens;
  const fresh = usage.inputTokens.noCache ?? Math.max(0, total - cacheRead - cacheWrite);
  return priceMultiplier(price, total || fresh + cacheRead + cacheWrite) * (inputCost(price, fresh, cacheRead, cacheWrite - shortWrites) +
    shortWrites * shortRate(price) / 1_000_000 +
    (usage.outputTokens.total ?? 0) * price.outputUsdPerMillion / 1_000_000);
}

/**
 * What to charge for a call once its stream ends. A finished call is final
 * only when the provider reported both input and output; a report missing
 * either side is charged provisionally, with the missing side filled in
 * conservatively. A call cut off after dispatch is charged at its
 * measured usage, the input the provider reported plus the output the
 * gateway received, provisionally until the ledger finalizes it; only when
 * the provider reported nothing is the whole hold charged.
 */
export function callSettlement(call: {
  dispatched: boolean; finished: boolean; usage?: LanguageModelV4Usage; receivedOutputTokens: number;
  shortWrites?: number; price?: ModelPricing; reservedUsd: number; worstInputUsd: number; outputCapTokens: number;
}): { actualUsd: number; pending: boolean; usage?: LanguageModelV4Usage } {
  const { usage, price, reservedUsd } = call;
  const measure = (value: LanguageModelV4Usage) => price ? usageCost(price, value, call.shortWrites) : 0;
  if (!call.dispatched) return { actualUsd: usage ? measure(usage) : 0, pending: false, usage };
  if (!price) return { actualUsd: reservedUsd, pending: true, usage };
  const inputKnown = usage !== undefined && (usage.inputTokens.total !== undefined || usage.inputTokens.noCache !== undefined);
  const outputKnown = usage?.outputTokens.total !== undefined;
  if (call.finished) {
    if (inputKnown && outputKnown) return { actualUsd: measure(usage), pending: false, usage };
    if (!inputKnown && !outputKnown) return { actualUsd: reservedUsd, pending: true, usage };
    const known = measure(usage!);
    const filled = inputKnown
      ? measure({ ...usage!, outputTokens: { ...usage!.outputTokens, total: call.outputCapTokens } })
      : known + call.worstInputUsd;
    return { actualUsd: Math.max(known, Math.min(reservedUsd, filled)), pending: true, usage };
  }
  if (!inputKnown) {
    return { actualUsd: Math.max(reservedUsd, usage ? measure(usage) : 0), pending: true, usage };
  }
  const received = { ...usage, outputTokens: { ...usage.outputTokens,
    total: Math.max(usage.outputTokens.total ?? 0, call.receivedOutputTokens) } };
  return { actualUsd: measure(received), pending: true, usage: received };
}

function mergeUsage(previous: LanguageModelV4Usage | undefined, current: LanguageModelV4Usage): LanguageModelV4Usage {
  if (!previous) return current;
  const input = current.inputTokens;
  const output = current.outputTokens;
  return {
    ...current,
    inputTokens: {
      total: input.total ?? previous.inputTokens.total,
      noCache: input.noCache ?? previous.inputTokens.noCache,
      cacheRead: input.cacheRead ?? previous.inputTokens.cacheRead,
      cacheWrite: input.cacheWrite ?? previous.inputTokens.cacheWrite,
    },
    outputTokens: {
      total: output.total ?? previous.outputTokens.total,
      text: output.text ?? previous.outputTokens.text,
      reasoning: output.reasoning ?? previous.outputTokens.reasoning,
    },
  };
}

type Call = StreamInput['request'];

function cacheBreak(options: unknown): boolean {
  const anthropic = (options as { anthropic?: { cacheControl?: unknown } } | undefined)?.anthropic;
  return Boolean(anthropic && typeof anthropic === 'object' && anthropic.cacheControl);
}

/**
 * Estimated prompt tokens and the end positions of its cache breakpoints, in
 * the provider's prefix order: tool definitions, then the prompt.
 */
export function promptLayout(call: Call): { tokens: number; breaks: number[] } {
  let position = 0;
  const breaks: number[] = [];
  const add = (value: unknown, marked: boolean) => {
    position += estimateTokens(JSON.stringify(value) ?? '');
    if (marked) breaks.push(position);
  };
  for (const tool of call.tools ?? []) add(tool, tool.type === 'function' && cacheBreak(tool.providerOptions));
  for (const message of call.prompt) {
    if (typeof message.content === 'string') {
      add(message, cacheBreak(message.providerOptions));
      continue;
    }
    for (const part of message.content) {
      add(part, cacheBreak(part.providerOptions) ||
        (part.type === 'tool-result' && 'providerOptions' in part.output && cacheBreak(part.output.providerOptions)));
    }
    add({ role: message.role }, cacheBreak(message.providerOptions));
  }
  // Framing, settings and anything the walk did not see.
  const tokens = Math.max(position, estimateTokens(JSON.stringify(call))) + 64;
  // Request-level cache control caches the whole prompt.
  if (cacheBreak(call.providerOptions)) breaks.push(tokens);
  return { tokens, breaks };
}

export interface InputEstimate {
  /** Every input token written to a fresh cache entry (or uncached): the bound for one call. */
  worstUsd: number;
  /**
   * Input as the provider prices a warm cache: the prefix through the
   * second-to-last breakpoint was cached by an earlier turn and is read, the
   * suffix through the last breakpoint is written, and the rest is uncached.
   */
  expectedUsd: number;
  /** Output price per token at this prompt's size. */
  outputRate: number;
}

function inputRates(price: ModelPricing, cached: boolean) {
  const input = price.inputUsdPerMillion / 1_000_000;
  const read = (price.cacheReadUsdPerMillion ?? price.inputUsdPerMillion) / 1_000_000;
  const write = cached ? Math.max(input, (price.cacheWriteUsdPerMillion ?? price.inputUsdPerMillion) / 1_000_000) : input;
  return { input, read, write };
}

export function estimateInput(price: ModelPricing, call: Call): InputEstimate {
  const { tokens, breaks } = promptLayout(call);
  const multiplier = priceMultiplier(price, tokens);
  const rates = inputRates(price, breaks.length > 0);
  const last = breaks.at(-1) ?? 0;
  const read = breaks.at(-2) ?? 0;
  return {
    worstUsd: multiplier * tokens * rates.write,
    expectedUsd: multiplier * (read * rates.read + (last - read) * rates.write + (tokens - last) * rates.input),
    outputRate: multiplier * price.outputUsdPerMillion / 1_000_000,
  };
}

/** Kept for callers that size a single call: the worst-case input cost. */
export function reservationInput(price: ModelPricing, call: Call) {
  return estimateInput(price, call).worstUsd;
}

/**
 * The cost of the turn that must still fit when this call ends: this prompt
 * (now cached through its last breakpoint), this call's output and one full
 * batch of tool results (written as the next turn's new suffix), the finish
 * instruction, and a finish answer of up to 4,096 tokens.
 */
export function finishHeadroom(price: ModelPricing & { maxOutputTokens: number }, call: Call, maxOutput: number) {
  const { tokens, breaks } = promptLayout(call);
  const next = tokens + maxOutput + Math.ceil(TURN_BYTES / ASCII_CHARS_PER_TOKEN) + 512;
  const multiplier = priceMultiplier(price, next);
  const rates = inputRates(price, breaks.length > 0);
  const cached = breaks.at(-1) ?? 0;
  return multiplier * (cached * rates.read + (next - cached) * rates.write +
    Math.min(4096, price.maxOutputTokens) * price.outputUsdPerMillion / 1_000_000);
}

function statusCode(error: unknown) {
  const status = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' ? status : undefined;
}

function retryableStatus(status: number) {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

function retryDelay(error: unknown, attempt: number, status: number | undefined) {
  const info = error as { responseHeaders?: Record<string, string>; isRetryable?: boolean; code?: string };
  if (!((status !== undefined && retryableStatus(status)) ||
      (status === undefined && (info?.isRetryable || error instanceof TypeError ||
        /^(ECONN|EPIPE|ETIMEDOUT|EAI_AGAIN|UND_ERR)/.test(info?.code ?? ''))))) return undefined;
  const header = info.responseHeaders?.['retry-after'];
  const retryAfter = header === undefined ? 0 : /^\d+(\.\d+)?$/.test(header)
    ? Number(header) * 1000 : Date.parse(header) - Date.now();
  return Math.max(Number.isFinite(retryAfter) ? retryAfter : 0, 150 * 2 ** attempt * (1 + Math.random()));
}

/** The provider's shortest prompt cache lifetime (Anthropic's default, five minutes). */
export const PROMPT_CACHE_TTL_MS = 5 * 60_000;

/**
 * Remembers when each claim last dispatched a model call, to tell whether the
 * prefix the next call expects to read from the provider's cache can still be
 * there. The first call of a claim, and one after the cache lifetime, are
 * treated as cold. Process memory only: after a restart every claim starts cold,
 * which only makes the next call's hold more conservative.
 */
export function promptCacheTracker(ttlMs = PROMPT_CACHE_TTL_MS, now: () => number = Date.now) {
  const last = new Map<string, number>();
  return {
    warm(key: string) {
      const at = last.get(key);
      return at !== undefined && now() - at < ttlMs;
    },
    dispatched(key: string) {
      const at = now();
      if (last.size >= 1024) for (const [entry, when] of last) if (at - when >= ttlMs) last.delete(entry);
      last.set(key, at);
    },
  };
}

type AssistantInput = Pick<StreamInput, 'request'> & { attemptLimit: 1; endgame?: never };

export async function streamModel(input: StreamInput | AssistantInput, profile: ModelProfile, deps: {
  signal: AbortSignal;
  assistant?: { callId: string; effort?: AssistantDone['effort']; release(): void };
  availableMs: number;
  /**
   * Whether an earlier call of this claim can have left this prompt's prefix
   * in the provider's cache. Omitted means warm. A cold call is sized from its
   * worst-case input: every token written to the cache.
   */
  cacheWarm?: boolean;
  reserve(request: Omit<ReserveRequest, 'capability'>): Promise<ReserveResponse | ReserveRefused>;
  settle(request: SettleRequest & { served_model?: string }): Promise<void | AssistantDone>;
  invoke(call: LanguageModelV4CallOptions, activity: () => void, observe: UsageObserver, dispatched: () => void, respond: (status: number) => void):
    PromiseLike<{ stream: ReadableStream<LanguageModelV4StreamPart> }>;
  finished(): void | Promise<void>;
  secrets: string[];
  onSecret?: () => void;
}) {
  const assistant = deps.assistant;
  const call = input.request;
  validateCall(profile, call);
  const claudeAssistant = assistant && (profile.provider === 'anthropic' || profile.provider === 'vertex');
  const attempts = input.attemptLimit ?? 3;
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > 3 ||
      (input.endgame !== undefined && typeof input.endgame !== 'boolean')) denied();
  const deadline = performance.now() + deps.availableMs;
  const fallbacks = call.providerOptions?.anthropic?.fallbacks;
  const prices = Array.isArray(fallbacks) ? (profile.servedPrices ?? []).filter((price) =>
    fallbacks.some((entry) => entry && typeof entry === 'object' && 'model' in entry && entry.model === price.model)) : [];
  const candidates = [profile, ...prices.map((price) => ({ ...profile, ...price, longContext: price.longContext }))];
  // Reserve at the more expensive tier even with custom write pricing.
  const bounds = claudeAssistant ? candidates.map(price => assistantPrice(price, true)) : candidates;
  const estimates = bounds.map((price) => estimateInput(price, call));
  const worstInput = Math.max(...estimates.map(({ worstUsd }) => worstUsd));
  const inputUsd = deps.cacheWarm === false ? worstInput : Math.max(...estimates.map(({ expectedUsd }) => expectedUsd));
  const rate = Math.max(...estimates.map(({ outputRate }) => outputRate));
  const maxOutput = Math.min(call.maxOutputTokens!, profile.maxOutputTokens);
  const headroom = input.endgame === false
    ? Math.max(...candidates.map((price) => finishHeadroom({ ...price, maxOutputTokens: profile.maxOutputTokens }, call, maxOutput)))
    : undefined;
  // Ask for the worst case (a cold cache and full output). The ledger clamps
  // the hold to the room left, and the call only needs its expected input
  // (warm-cache prices unless the cache is cold) plus a little output; output
  // is then limited to what the hold affords after that input.
  const reservation = await deps.reserve({ kind: 'model',
    concurrent_upper_usd: Math.max(worstInput + maxOutput * rate, ...bounds.map(price => concurrentUpper(price, call, maxOutput))),
    amount_usd: worstInput + maxOutput * rate, minimum_usd: inputUsd + Math.min(32, maxOutput) * rate,
    ...(headroom !== undefined && { headroom_usd: headroom }),
  });
  if ('level' in reservation) {
    throw new HttpError(402, 'model.budget_reached', `budget reached: ${budgetScope(reservation) ?? 'unknown'}`);
  }
  const affordable = rate && reservation.amount_usd !== undefined
    ? Math.floor((reservation.amount_usd - inputUsd + 1e-10) / rate) : maxOutput;
  const abort = new AbortController();
  const signal = AbortSignal.any([deps.signal, abort.signal]);
  const encode = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start: (controller) => inSpan('model.call', async (span) => {
      let usage: LanguageModelV4Usage | undefined;
      let creation: CacheCreation | undefined;
      let served = profile.model;
      let reportedModel: string | undefined;
      let finish: Extract<LanguageModelV4StreamPart, { type: 'finish' }> | undefined;
      let received = false;
      let dispatched = false;
      let responseStatus: number | undefined;
      let emitted = false;
      let failed = false;
      const send = (event: string, data: unknown, rejectionStatus?: number) => {
        if (assistant) {
          if (abort.signal.aborted || event === 'activity' || event === 'attempt') return;
          if (event === 'error') data = assistantFailure(rejectionStatus, data === 'context_full');
        }
        if (!signal.aborted || (assistant && (event === 'error' || event === 'done'))) controller.enqueue(encode.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      const relay = (part: LanguageModelV4StreamPart) => {
        if (signal.aborted) return;
        send('part', part);
      };
      const parts: { data: LanguageModelV4StreamPart; check: string; channel: string }[] = [];
      const closedChannels = new Set<string>();
      let patterns: string[] = [];
      let window = 0;
      let receivedBytes = 0;
      const receivedInputs = new Map<string, number>();
      const emit = (part: LanguageModelV4StreamPart) => {
        if (part.type === 'error') throw part.error;
        // Output the provider generated, whether or not it was relayed yet.
        if (part.type === 'text-delta' || part.type === 'reasoning-delta') receivedBytes += Buffer.byteLength(part.delta);
        if (part.type === 'tool-input-delta') {
          const bytes = Buffer.byteLength(part.delta);
          receivedInputs.set(part.id, (receivedInputs.get(part.id) ?? 0) + bytes);
          receivedBytes += bytes;
        }
        if (part.type === 'tool-call') {
          receivedBytes += Math.max(0, Buffer.byteLength(part.input) - (receivedInputs.get(part.toolCallId) ?? 0));
        }
        if (part.type === 'finish') usage = mergeUsage(usage, part.usage);
        if (part.type === 'finish' && part.finishReason.unified === 'interrupted') throw new Error('incomplete model stream');
        if (part.type === 'response-metadata' && part.modelId) served = reportedModel = part.modelId;
        const check = part.type === 'text-delta' || part.type === 'reasoning-delta' || part.type === 'tool-input-delta' ? part.delta : '';
        const channel = 'id' in part && /^(text|reasoning|tool-input)-(start|delta|end)$/.test(part.type)
          ? `${part.type.slice(0, part.type.lastIndexOf('-'))}:${part.id}` : '';
        if (channel && part.type.endsWith('-end')) closedChannels.add(channel);
        const text = parts.filter((part) => part.channel === channel).map((part) => part.check).join('') + check;
        const json = JSON.stringify(part);
        if (patterns.some((secret) => text.includes(secret) || json.includes(JSON.stringify(secret).slice(1, -1)) ||
            (part.type === 'tool-call' && part.input.includes(secret)))) {
          deps.onSecret?.();
          throw new Error('secret_in_model_output');
        }
        if (part.type === 'finish') { finish = part; return; }
        emitted ||= part.type === 'text-delta' || part.type === 'reasoning-delta' || part.type === 'tool-call' || part.type === 'tool-input-delta';
        parts.push({ data: part, check, channel });
        while (parts.length) {
          const first = parts[0]!;
          if (first.check && !closedChannels.has(first.channel) && parts.filter((part) => part.channel === first.channel).reduce((n, part) => n + part.check.length, 0) - first.check.length < window - 1) break;
          relay(parts.shift()!.data);
        }
      };
      try {
        for (let attempt = 0; attempt < attempts; attempt++) {
          try {
            signal.throwIfAborted();
            // Report attempts separately so the worker can enforce the same retry cap.
            if (input.attemptLimit !== undefined) send('attempt', attempt + 1);
            const { stream } = await deps.invoke({ ...call, maxOutputTokens: Math.min(maxOutput, affordable), abortSignal: signal }, () => {
              received = true;
              send('activity', null);
            }, (model, partial, split) => {
              if (split) creation = split;
              if (model) served = model;
              usage = mergeUsage(usage, partial);
            }, () => { dispatched = true; }, (status) => { responseStatus = status; });
            dispatched = true;
            patterns = [...new Set(deps.secrets.flatMap(releasedForms))];
            window = Math.max(0, ...patterns.map((value) => value.length));
            const reader = stream.getReader();
            const cancel = () => { void reader.cancel().catch(() => undefined); };
            signal.addEventListener('abort', cancel, { once: true });
            try {
              signal.throwIfAborted();
              while (true) {
                const next = await reader.read();
                signal.throwIfAborted();
                if (next.done) break;
                emit(next.value);
              }
            } finally {
              signal.removeEventListener('abort', cancel);
              cancel();
            }
            if (!finish) throw new Error('incomplete model stream');
            // Vertex exposes modelVersion on the wire, but its SDK metadata
            // may carry only a response ID. Preserve the other parts as sent.
            if (profile.provider === 'vertex-gemini' && served !== reportedModel) {
              emit({ type: 'response-metadata', modelId: served });
            }
            break;
          } catch (error) {
            const status = responseStatus ?? statusCode(error);
            if (definitiveProviderRejection(status) && !received && !emitted && !usage) dispatched = false;
            const wait = retryDelay(error, attempt, status);
            if ((dispatched && status === undefined) || received || emitted || usage || wait === undefined ||
                attempt === attempts - 1 || performance.now() + wait >= deadline) throw error;
            dispatched = false;
            responseStatus = undefined;
            log.warn('Retrying provider stream', { provider: profile.provider, model: profile.model,
              status: statusCode(error), attempt: attempt + 1, delay_ms: Math.ceil(wait) });
            const heartbeat = setInterval(() => send('activity', null), 250);
            try { await delay(wait, undefined, { signal }); }
            finally { clearInterval(heartbeat); }
          }
        }
      } catch (error) {
        failed = true;
        const status = responseStatus ?? statusCode(error);
        const message = error instanceof Error ? error.message : String(error);
        const code = signal.aborted ? 'model.interrupted' : message === 'secret_in_model_output' ? message :
          /context (window|length)|prompt is too long|maximum context length|input token count.*exceeds|maximum (number of )?input tokens/i.test(message) ? 'context_full' :
          status !== undefined && status >= 400 && status < 500 && !retryableStatus(status) ? 'model.permanent_failure' : 'model.call_failed';
        const rejection = assistant && !signal.aborted && !emitted && !finish && definitiveProviderRejection(status)
          ? status : undefined;
        if (rejection !== undefined) {
          log.warn('Assistant model request rejected', rejectionFields(error, rejection, deps.secrets));
          // A refused request with no usage is final at zero. Release its
          // exposure before done so a fresh call can use the same budget.
          if (!usage) dispatched = false;
        } else if (!signal.aborted) {
          log.warn('Provider stream failed', { provider: profile.provider, model: profile.model, code, status });
        }
        send('error', code, rejection);
      }
      const servedPrice = served === profile.model ? profile : profile.servedPrices?.find((item) => item.model === served);
      const price = claudeAssistant && servedPrice ? assistantPrice(servedPrice) : servedPrice;
      const reserved = reservation.amount_usd ?? worstInput + maxOutput * rate;
      const { shortWrites, missingSplit } = claudeAssistant && price
        ? assistantWrites(call, price, usage?.inputTokens.cacheWrite ?? 0, creation) : {};
      const { actualUsd, pending: incomplete, usage: charged } = callSettlement({ dispatched, finished: Boolean(finish), usage, shortWrites,
        receivedOutputTokens: Math.ceil(receivedBytes / 3), price, reservedUsd: reserved, worstInputUsd: worstInput,
        outputCapTokens: Math.min(maxOutput, affordable) });
      const pending = incomplete || Boolean(missingSplit);
      if (pending) log.warn('Model usage pending reconciliation', { reservation_id: reservation.reservation_id });
      const model = identifier(price?.model ?? profile.model);
      if (model) span.setAttribute('gen_ai.response.model', model);
      span.setAttribute('gen_ai.usage.input_tokens', charged?.inputTokens.total ?? 0);
      span.setAttribute('gen_ai.usage.output_tokens', charged?.outputTokens.total ?? 0);
      span.setAttribute('runbook.model.cost_usd', actualUsd);
      try {
        const done = await deps.settle({ reservation_id: reservation.reservation_id, actual_usd: actualUsd,
          ...(assistant && { served_model: price?.model ?? profile.model }),
          ...(pending && { usage_pending: true }),
          usage: charged && (charged.inputTokens.total !== undefined || charged.outputTokens.total !== undefined)
            ? { input_tokens: charged.inputTokens.total ?? 0, output_tokens: charged.outputTokens.total ?? 0,
              cached_tokens: charged.inputTokens.cacheRead ?? 0, cache_write_tokens: charged.inputTokens.cacheWrite ?? 0 } : {},
        });
        if (!failed && finish && !signal.aborted) {
          if (!price) send('error', 'model.unpriced_served_model');
          else {
            await deps.finished();
            for (const part of parts) send('part', part.data);
            send('part', finish);
          }
        }
        if (assistant && done) send('done',done);
      } catch {
        send('error', 'model.settlement_failed');
        // If the ledger cannot acknowledge the charge, leave the call open
        // for reconciliation. Never report a final cost before it commits.
        if (assistant) send('done', {
          call_id: assistant.callId, provider: profile.provider, model: price?.model ?? profile.model, effort: assistant.effort,
          ...modelLimits(profile.provider, price?.model ?? profile.model, profile.maxOutputTokens),
          input_tokens: charged?.inputTokens.total ?? 0, output_tokens: charged?.outputTokens.total ?? 0,
          cached_tokens: charged?.inputTokens.cacheRead ?? 0, cost_usd: actualUsd, final: false,
        } satisfies AssistantDone);
      } finally {
        assistant?.release();
      }
      if (!abort.signal.aborted) controller.close();
    }),
    cancel() { abort.abort(); },
  });
  return { body, headers: { 'content-type': 'text/event-stream', 'x-content-type-options': 'nosniff' } };
}
