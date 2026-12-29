import { expect, it } from 'vitest';
import { modelLimits } from '../src/model-pricing.ts';

it('reports known Claude and Gemini windows and caps provider output at the profile limit', () => {
  for (const model of ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-2', 'claude-haiku-5-5']) {
    expect(modelLimits('anthropic', model)).toEqual({ context_window: 1_000_000, max_output_tokens: 128_000 });
    expect(modelLimits('vertex', 'publishers/anthropic/models/' + model + '@20261201', 4096)).toEqual({
      context_window: 1_000_000,
      max_output_tokens: 4096,
    });
  }
  expect(modelLimits('anthropic', 'claude-haiku-4-5-20251001', 100_000)).toEqual({
    context_window: 200_000,
    max_output_tokens: 64_000,
  });
  for (const model of ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-4-hydrogen']) {
    expect(modelLimits('vertex-gemini', model, 32_000)).toEqual({ context_window: 1_048_576, max_output_tokens: 32_000 });
  }
  expect(modelLimits('openai-compatible', 'claude-opus-5-6')).toEqual({});
  expect(modelLimits('vertex', 'claude-opus-5-unknown', 512)).toEqual({ max_output_tokens: 512 });
});
