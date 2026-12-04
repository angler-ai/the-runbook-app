import { expect, test } from 'vitest';
import { Exchanges } from '../src/egress/receipts.ts';

test('a lost upstream response consumes send permission and gives no confirmable exchange', async () => {
  let sends = 0;
  const exchanges = new Exchanges({
    begin: async () => 'operation-1', confirm: async () => { throw new Error('unexpected confirmation'); },
  });
  const attempt = async () => {
    await exchanges.begin({ connection: 'deliver', route: 'post', request_fingerprint: 'a'.repeat(64) });
    sends++;
    throw new Error('transport lost');
  };
  await expect(attempt()).rejects.toThrow('transport lost');
  await expect(attempt()).rejects.toThrow('egress denied');
  await expect(exchanges.confirm('operation-1', 'provider:42')).rejects.toThrow('egress denied');
  expect(sends).toBe(1);
});

test('an uncertain fence reply gives no permission to dispatch, including on the next call', async () => {
  let fences = 0;
  const exchanges = new Exchanges({
    begin: async () => { fences++; throw new Error('reply lost'); }, confirm: async () => {},
  });
  const command = { connection: 'deliver', route: 'post', request_fingerprint: 'a'.repeat(64) };
  await expect(exchanges.begin(command)).rejects.toThrow('reply lost');
  await expect(exchanges.begin(command)).rejects.toThrow('egress denied');
  expect(fences).toBe(1);
});
