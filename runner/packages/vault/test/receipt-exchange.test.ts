import { expect, it, vi } from 'vitest';
import { ReleaseService } from '../src/releases.ts';

it('passes recovery confirmations to core without authorizing a send', async () => {
  const claims = {
    reach: 'read',
    project_id: 'pr_ops',
    group_id: 'rg_main',
    runner_id: 'runner_1',
    exp: 60,
    operation: { reference: 'receipt_1', provider_ref: 'upstream-42' },
  };
  const exchange = vi.fn();
  const grant = vi.fn().mockResolvedValue({ claims });
  const service = new ReleaseService({
    now: () => new Date(0),
    pool: { query: vi.fn().mockResolvedValue({ rows: [{ group_id: claims.group_id }] }) },
    core: { verify: vi.fn().mockResolvedValue(claims), grant, exchange },
  } as unknown as ConstructorParameters<typeof ReleaseService>[0]);
  const receipt = {
    capability: 'signed-recovery-capability',
    exchange_id: 'a'.repeat(32),
    provider_ref: 'upstream-42',
  };
  await service.exchange('confirm', receipt);
  expect(exchange).toHaveBeenCalledExactlyOnceWith(claims, 'confirm', {
    exchange_id: receipt.exchange_id,
    provider_ref: receipt.provider_ref,
  });
  expect(grant).not.toHaveBeenCalled();
  await expect(service.exchange('send', {
    capability: receipt.capability,
    connection: 'connection_1',
    route: 'write',
    request_fingerprint: 'b'.repeat(64),
  })).rejects.toMatchObject({ code: 'release.not_allowed' });
  expect(exchange).toHaveBeenCalledTimes(1);
});
