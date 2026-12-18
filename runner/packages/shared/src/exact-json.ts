// JSON with exact integers. JSON.parse reads every number as a double, so an
// integer past 2^53 (a BigQuery job count, a Slack timestamp written as a
// number, a 64-bit ID) silently changes on its way through the runner.
// Here such an integer becomes a bigint, and it is written back digit for
// digit. Safe integers and fractions stay ordinary numbers.

const integerLiteral = /^-?(?:0|[1-9]\d*)$/;
// Node 22 implements JSON.rawJSON; the TypeScript lib does not declare it yet.
const rawJSON = (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON;

/** JSON.parse that keeps integers above 2^53 exact, as bigints. */
export function parseExact(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && context?.source !== undefined &&
      integerLiteral.test(context.source) ? BigInt(context.source) : value);
}

/** JSON.stringify that writes bigints as exact JSON integers. */
export function stringifyExact(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) => typeof entry === 'bigint' ? rawJSON(entry.toString()) : entry);
}

function map(value: unknown, leaf: (value: bigint) => unknown): unknown {
  if (typeof value === 'bigint') return leaf(value);
  if (Array.isArray(value)) return value.map((entry) => map(entry, leaf));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, map(entry, leaf)]));
  }
  return value;
}

/** A copy any JSON.stringify caller (an HTTP client) writes exactly. */
export const toWire = (value: unknown): unknown => map(value, (big) => rawJSON(big.toString()));

/** A copy for checks that only know doubles, such as JSON Schema validation. */
export const approximate = (value: unknown): unknown => map(value, Number);

/** A copy whose bigints are decimal strings, for a service that parses JSON lossily. */
export const bigintsAsText = (value: unknown): unknown => map(value, String);

/**
 * Undo bigintsAsText where `returned` (the service's answer) left a value
 * unchanged. A string that differs, such as a redacted one, is kept as it is.
 */
export function restoreBigints(original: unknown, returned: unknown): unknown {
  if (typeof original === 'bigint') return returned === original.toString() ? original : returned;
  if (Array.isArray(original) && Array.isArray(returned) && original.length === returned.length) {
    return returned.map((entry, index) => restoreBigints(original[index], entry));
  }
  if (original !== null && typeof original === 'object' && !Array.isArray(original) &&
      returned !== null && typeof returned === 'object' && !Array.isArray(returned)) {
    const source = original as Record<string, unknown>;
    return Object.fromEntries(Object.entries(returned).map(([key, entry]) =>
      [key, Object.hasOwn(source, key) ? restoreBigints(source[key], entry) : entry]));
  }
  return returned;
}
