import { expect, test, vi } from 'vitest';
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

test('overlapping confirmations of one reference share one fence call; another reference is refused', async () => {
  let release!: () => void;
  const confirm = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
  const exchanges = new Exchanges({ begin: async () => 'operation-1', confirm });
  await exchanges.begin({ connection: 'deliver', route: 'post', request_fingerprint: 'a'.repeat(64) });
  exchanges.observe('operation-1');
  const first = exchanges.confirm('operation-1', 'C1:1');
  const second = exchanges.confirm('operation-1', 'C1:1');
  await expect(exchanges.confirm('operation-1', 'C1:2')).rejects.toThrow('egress denied');
  release();
  await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);
  await expect(exchanges.confirm('operation-1', 'C1:1')).resolves.toBeUndefined();
  await expect(exchanges.confirm('operation-1', 'C1:2')).rejects.toThrow('egress denied');
  expect(confirm).toHaveBeenCalledTimes(1);
});

test('a failed confirmation can be retried with the same reference', async () => {
  const confirm = vi.fn().mockRejectedValueOnce(new Error('core unavailable')).mockResolvedValueOnce(undefined);
  const exchanges = new Exchanges({ begin: async () => 'operation-1', confirm });
  await exchanges.begin({ connection: 'deliver', route: 'post', request_fingerprint: 'a'.repeat(64) });
  exchanges.observe('operation-1');
  await expect(exchanges.confirm('operation-1', 'C1:1')).rejects.toThrow('core unavailable');
  await expect(exchanges.confirm('operation-1', 'C1:1')).resolves.toBeUndefined();
  expect(confirm).toHaveBeenCalledTimes(2);
});
