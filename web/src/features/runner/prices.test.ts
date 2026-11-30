import { describe, expect, it } from 'vitest';
import { usd } from './Models';

describe('usd', () => {
  it('always shows cents, keeps sub-cent rates and names unset rates', () => {
    expect(usd(0.1)).toBe('$0.10');
    expect(usd(2)).toBe('$2.00');
    expect(usd(2.5)).toBe('$2.50');
    expect(usd(0.075)).toBe('$0.075');
    expect(usd(undefined)).toBe('Default');
  });
});
