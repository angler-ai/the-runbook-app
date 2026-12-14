import { VaultError } from '../src/errors.ts';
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

it('checks the original function capability after a cold start and logs a refused recheck safely', async () => {
  let now = 0;
  const claims = {
    sub: 'sr_cold', claim_id: 'clm_live', generation: 1, runner_id: 'rn_native', group_id: 'rg_main',
    project_id: 'pr_ops', exp: 300, step_deadline_ms: 300_000, connections: ['cred_reader'],
    function: { protocol_version: 1, project_id: 'pr_ops', claim_id: 'clm_live', generation: 1,
      purpose: { kind: 'published' }, deadline_ms: 300_000, execution: { group_id: 'rg_main', connections: {
        reader: { connection_id: 'cred_reader', privilege: 'read', fingerprint: 'a'.repeat(64), permits_mutation: false },
      } } },
  };
  const grant = vi.fn().mockResolvedValue({ claims: { ...claims, iat: 120, jti: 'new' } });
  const warn = vi.fn();
  const service = new ReleaseService({
    now: () => new Date(now), log: { warn },
    pool: { query: vi.fn().mockResolvedValue({ rows: [{ group_id: claims.group_id }] }) },
    core: { verify: vi.fn().mockResolvedValue(claims), grant },
  } as unknown as ConstructorParameters<typeof ReleaseService>[0]);
  now += 120_000;
  await expect(service.checkDispatch('sensitive')).resolves.toBe(claims);
  const denied = new VaultError(409, 'spec.function_runner_unavailable', 'sensitive');
  grant.mockRejectedValueOnce(denied);
  await expect(service.checkDispatch('sensitive')).rejects.toBe(denied);
  expect(warn).toHaveBeenCalledWith('egress dispatch denied', expect.objectContaining({
    step_run_id: 'sr_cold', code: denied.code, status: 409,
  }));
  grant.mockRejectedValueOnce(denied);
  await expect(service.checkDispatch('sensitive')).rejects.toBe(denied);
  expect(warn).toHaveBeenCalledTimes(1);
  claims.sub = 'sr_other';
  grant.mockRejectedValueOnce(denied);
  await expect(service.checkDispatch('sensitive')).rejects.toBe(denied);
  expect(warn).toHaveBeenLastCalledWith('egress dispatch denied', expect.objectContaining({ step_run_id: 'sr_other' }));
  claims.sub = 'sr_cold';
  now += 30_000;
  grant.mockRejectedValueOnce(denied);
  await expect(service.checkDispatch('sensitive')).rejects.toBe(denied);
  expect(warn).toHaveBeenCalledTimes(3);
  grant.mockResolvedValueOnce({ claims: { ...claims, connections: [] } });
  await expect(service.checkDispatch('sensitive')).rejects.toMatchObject({ code: 'release.not_allowed' });
  expect(warn).toHaveBeenLastCalledWith('egress dispatch denied', expect.objectContaining({ reason: 'grant_policy_changed' }));
  for (let i = 0; i < 35; i++) {
    claims.sub = 'sr_' + i;
    grant.mockRejectedValueOnce(denied);
    await expect(service.checkDispatch('sensitive')).rejects.toBe(denied);
  }
  expect(warn.mock.calls.filter(([message]) => message === 'egress dispatch warning limit reached')).toHaveLength(1);
  expect(JSON.stringify(warn.mock.calls)).not.toContain('sensitive');
});
