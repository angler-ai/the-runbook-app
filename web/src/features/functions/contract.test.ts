import { expect, it } from 'vitest';
import { readContract, template, writeContract, type Language } from './contract';

it.each<Language>(['python', 'typescript'])(
  'round trips the %s contract without changing its code',
  (language) => {
    const source = template(language);
    const parsed = readContract(source, language);
    expect(parsed?.contract.inputs).toEqual({ name: { type: 'string', required: true } });
    const changed = writeContract(source, language, {
      ...parsed!.contract,
      connections: ['catalog'],
    });
    expect(readContract(changed, language)?.contract.connections).toEqual(['catalog']);
    expect(changed.slice(readContract(changed, language)!.end)).toBe(source.slice(parsed!.end));
  },
);

it('withholds derived fields for invalid headers', () => {
  expect(readContract('/* runbook-function:v1\ninputs: []\n*/', 'typescript')).toBeNull();
});
