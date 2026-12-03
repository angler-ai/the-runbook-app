import { Ajv2020 } from 'ajv/dist/2020.js';
import { createRequire } from 'node:module';
import type { FormatsPlugin } from 'ajv-formats';
import { StepStopped } from './limits.ts';

const addFormats = createRequire(import.meta.url)('ajv-formats') as FormatsPlugin;
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function compileOutputSchema(schema: unknown) {
  const nodes = [schema];
  while (nodes.length) {
    const node = nodes.pop();
    if (Array.isArray(node)) nodes.push(...node);
    if (!isObject(node)) continue;
    if ((typeof node.pattern === 'string' && node.pattern.length > 128) ||
        (isObject(node.patternProperties) && Object.keys(node.patternProperties).some((pattern) => pattern.length > 128))) {
      throw new StepStopped('invalid_output_schema');
    }
    for (const child of Object.values(node)) nodes.push(child);
  }
  // The core emits output schemas as JSON Schema 2020-12 (runbook-spec).
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv, ['date', 'date-time', 'email']);
  ajv.addFormat('uri', /^[a-z][a-z0-9+.-]*:\/\/\S+$/i);
  ajv.addFormat('duration', {
    type: 'string',
    validate(value: string) {
      if (!/^(?:\d+(?:ms|[smhd]))+$/.test(value)) return false;
      const millis: Record<string, bigint> = { ms: 1n, s: 1000n, m: 60000n, h: 3600000n, d: 86400000n };
      let total = 0n;
      for (const [, amount, unit] of value.matchAll(/(\d+)(ms|[smhd])/g)) {
        total += BigInt(amount!) * millis[unit!]!;
        if (total >= 2n ** 64n) return false;
      }
      return total > 0n;
    },
  });
  try {
    return ajv.compile(schema as object);
  } catch {
    throw new StepStopped('invalid_output_schema');
  }
}
