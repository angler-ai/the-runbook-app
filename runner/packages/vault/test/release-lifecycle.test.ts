// The durable release lifecycle: delivery intent before a push, withdrawal by
// release ID when a push's outcome is unknown, revocation recorded as
// requested until the gateway acknowledges it, and restart recovery that
// never drops a live release because of a transient lookup error.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeCore } from '@runbook/runner-shared/test-utils/fake-core';
import { FakeGateway } from '@runbook/runner-shared/test-utils/fake-gateway';
import { hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { sealSecret } from '@runbook/runner-shared/seal-client';
import { VaultError } from '../src/errors.ts';
import { REMOVAL_BOUND_MS, Renewer } from '../src/renewer.ts';
import { GROUP, type Harness, insertCredential, ORG, RUNNER, startHarness, TOKENS } from './helpers.ts';

const SECRET = 'fake-dd-key-lifecycle-EEEEEEEEEEEEEEEEEE';
const SR = 'sr_lifecycle';
const PROJECT = 'pr_ops';
const AGENT = 'ag_checker';
const VERSION = 'av_1';

describe.skipIf(!hasTestDatabase)('release lifecycle', () => {
  let h: Harness;
  let core: FakeCore;
  let gateway: FakeGateway;
  let credential: { id: string; hash: Buffer };

  beforeEach(async () => {
    const clock = { now: Date.now() };
    core = await new FakeCore({ now: () => clock.now, releaseToken: TOKENS.release }).start();
    gateway = await new FakeGateway(TOKENS.gateway).start();
    h = await startHarness({
      clock,
      core: { baseUrl: core.url, releaseToken: TOKENS.release },
      gateway: { baseUrl: gateway.url, token: TOKENS.gateway },
    });
    credential = await insertCredential(h, { name: 'datadog-readonly' });
    const key = (await h.call('GET', '/internal/ingest-key')).json;
    const blob = await sealSecret(key, {
      orgId: ORG, credentialId: credential.id, field: 'key', expectedVersion: 0, bindingHash: credential.hash, value: SECRET, now: h.clock.now,
    });
    expect((await h.call('POST', '/internal/seal', { blob })).status).toBe(200);
    await h.db.admin().query(
      `INSERT INTO agents (id, project_id, group_id, name, status, current_version_id) VALUES ($1, $2, $3, 'checker', 'active', $4)`,
      [AGENT, PROJECT, GROUP, VERSION],
    );
    await h.db.admin().query(
      `INSERT INTO agent_versions (id, agent_id, version, config, ceiling, created_by) VALUES ($1, $2, 1, $3, '{}', 'us_admin')`,
      [VERSION, AGENT, JSON.stringify({ credentials: [{ credential_id: credential.id, delivery: 'proxy' }] })],
    );
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await h?.close();
    await core?.close();
    await gateway?.close();
  });

  async function release(sr = SR) {
    const lease = core.leases.get(sr) ?? core.lease(sr, { credentials: [credential.id] });
    const cap = await h.call('POST', '/internal/capability',
      { step_run_id: sr, claim_id: lease.claim_id, generation: lease.generation, runner_id: RUNNER }, TOKENS.worker);
    return h.call('POST', '/internal/release', { capability: cap.json.capability, credential_id: credential.id, delivery: 'proxy' }, TOKENS.worker);
  }

  const rows = async () => (await h.db.admin().query(
    `SELECT id, status, reason, delivery_state, removal_state, removal_requested_at IS NOT NULL AS requested,
       removal_settled_at IS NOT NULL AS settled FROM releases ORDER BY created_at`)).rows;
  const actions = async () => (await h.db.admin().query(
    `SELECT action, detail FROM audit_log WHERE resource_id = $1 ORDER BY seq`, [credential.id])).rows as
    { action: string; detail: Record<string, unknown> }[];

  it('records the delivery intent before the push and acknowledges it after', async () => {
    const res = await release();
    expect(res.status).toBe(200);
    expect(await rows()).toEqual([{ id: res.json.release_id, status: 'live', reason: null, delivery_state: 'acknowledged',
      removal_state: null, requested: false, settled: false }]);
  });

  it('withdraws material whose push answer was lost', async () => {
    gateway.losePushAnswers = true;
    const res = await release();
    expect(res.status).toBe(502);
    expect(res.json.error.code).toBe('release.gateway_unavailable');
    // The gateway stored it, the vault could not tell: it removed it by release ID.
    const [pushed] = gateway.pushes;
    expect(pushed).toBeDefined();
    expect(gateway.deletes).toEqual([pushed!.release_id]);
    expect(gateway.material.size).toBe(0);
    expect(await rows()).toEqual([{ id: pushed!.release_id, status: 'failed', reason: 'delivery_failed', delivery_state: 'pending',
      removal_state: 'acknowledged', requested: true, settled: true }]);
    expect(core.revoked).toEqual([{ step_run_id: SR, credential_id: credential.id, reason: 'delivery_failed' }]);
    expect(h.vault.releases!.renewer.size).toBe(0);
  });

  it('keeps retrying the withdrawal of an unanswered push until the gateway acknowledges it', async () => {
    gateway.losePushAnswers = true;
    gateway.failDeletes = true;
    expect((await release()).status).toBe(502);
    const id = gateway.pushes[0]!.release_id;
    expect(gateway.material.has(id)).toBe(true);
    expect(await rows()).toMatchObject([{ status: 'failed', removal_state: 'requested', settled: false }]);
    gateway.failDeletes = false;
    // A restarted vault finds the pending removal in the database.
    const fresh = new Renewer(h.vault.releases!.d);
    await fresh.runDue();
    expect(gateway.material.has(id)).toBe(false);
    expect(await rows()).toMatchObject([{ status: 'failed', removal_state: 'acknowledged', settled: true }]);
    expect((await actions()).map((a) => a.action)).toContain('credential.removal_acknowledged');
  });

  it('a restarted vault withdraws a release it pushed but never acknowledged to the worker', async () => {
    const res = await release();
    const id = res.json.release_id as string;
    // The vault stopped after the push, before it recorded the acknowledgement and answered the worker.
    await h.db.admin().query(`UPDATE releases SET delivery_state = 'pending' WHERE id = $1`, [id]);
    const fresh = new Renewer(h.vault.releases!.d);
    expect(await fresh.loadLive()).toEqual({ loaded: 0, skipped: 0, failed: 0, withdrawn: 1 });
    expect(fresh.size).toBe(0);
    expect(gateway.material.has(id)).toBe(false);
    expect(await rows()).toMatchObject([{ id, status: 'failed', reason: 'delivery_uncertain', removal_state: 'acknowledged' }]);
    expect(core.revoked).toEqual([{ step_run_id: SR, credential_id: credential.id, reason: 'delivery_uncertain' }]);
    expect((await actions()).at(-1)).toMatchObject({ action: 'credential.release_failed', detail: { release_id: id, reason: 'delivery_uncertain' } });
  });

  it('records a revocation as requested until the gateway acknowledges the removal, then as acknowledged', async () => {
    const id = (await release()).json.release_id as string;
    gateway.failDeletes = true;
    await h.db.admin().query(`UPDATE credentials SET status = 'revoked' WHERE id = $1`, [credential.id]);
    const renewer = h.vault.releases!.renewer;
    await renewer.runDue();
    expect(renewer.size).toBe(0);
    expect(gateway.material.has(id)).toBe(true);
    expect(await rows()).toMatchObject([{ id, status: 'revoked', reason: 'credential.revoked', removal_state: 'requested', settled: false }]);
    expect((await actions()).at(-1)).toMatchObject({ action: 'credential.revocation_requested',
      detail: { release_id: id, reason: 'credential.revoked', removal: 'requested' } });
    // Still refused: the retry backs off, and the row stays requested.
    await renewer.runDue();
    expect(await rows()).toMatchObject([{ removal_state: 'requested' }]);
    gateway.failDeletes = false;
    h.clock.now += 61_000;
    await renewer.runDue();
    expect(gateway.material.has(id)).toBe(false);
    expect(await rows()).toMatchObject([{ id, status: 'revoked', removal_state: 'acknowledged', settled: true }]);
    expect((await actions()).at(-1)).toMatchObject({ action: 'credential.removal_acknowledged', detail: { release_id: id, removal: 'acknowledged' } });
    expect(core.revoked).toEqual([{ step_run_id: SR, credential_id: credential.id, reason: 'credential.revoked' }]);
  });

  it('records a removal the gateway never acknowledges as expired once the material cannot outlive it', async () => {
    const id = (await release()).json.release_id as string;
    gateway.failDeletes = true;
    await h.db.admin().query(`UPDATE credentials SET status = 'revoked' WHERE id = $1`, [credential.id]);
    await h.vault.releases!.renewer.runDue();
    h.clock.now += REMOVAL_BOUND_MS;
    const attempts = gateway.deleteAttempts.length;
    await h.vault.releases!.renewer.runDue();
    expect(gateway.deleteAttempts).toHaveLength(attempts);
    expect(await rows()).toMatchObject([{ id, removal_state: 'expired', settled: true }]);
    expect((await actions()).at(-1)).toMatchObject({ action: 'credential.removal_expired', detail: { removal: 'expired' } });
    await h.vault.releases!.renewer.runDue();
    expect(gateway.deleteAttempts).toHaveLength(attempts);
  });

  it('an acknowledged removal is audited as revoked at once', async () => {
    const id = (await release()).json.release_id as string;
    await h.db.admin().query(`UPDATE credentials SET status = 'revoked' WHERE id = $1`, [credential.id]);
    await h.vault.releases!.renewer.runDue();
    expect(await rows()).toMatchObject([{ id, status: 'revoked', removal_state: 'acknowledged', settled: true }]);
    expect((await actions()).at(-1)).toMatchObject({ action: 'credential.revoked', detail: { removal: 'acknowledged' } });
  });

  it('keeps a release tracked, with its material dropped, when ending it cannot be recorded, and ends it on the next pass', async () => {
    const id = (await release()).json.release_id as string;
    await h.db.admin().query(`UPDATE credentials SET status = 'revoked' WHERE id = $1`, [credential.id]);
    const renewer = h.vault.releases!.renewer;
    await h.db.admin().query('REVOKE UPDATE ON releases FROM rb_vault');
    try {
      await renewer.runDue();
    } finally {
      await h.db.admin().query('GRANT UPDATE ON releases TO rb_vault');
    }
    // Failing closed: the material went, the row did not change, and the release is still tracked.
    expect(gateway.material.has(id)).toBe(false);
    expect(renewer.size).toBe(1);
    expect(await rows()).toMatchObject([{ id, status: 'live' }]);
    await renewer.runDue();
    expect(renewer.size).toBe(0);
    expect(await rows()).toMatchObject([{ id, status: 'revoked', reason: 'credential.revoked', removal_state: 'acknowledged' }]);
  });

  it('a credential revocation whose gateway fence fails still ends the live releases durably', async () => {
    const id = (await release()).json.release_id as string;
    gateway.failDeletes = true;
    const fence = vi.spyOn(h.vault.releases!.d.gateway, 'revokeCredential').mockRejectedValue(
      new VaultError(502, 'release.gateway_unavailable', 'the gateway refused credential revocation'));
    const res = await h.call('POST', '/internal/revoke', { credential_id: credential.id, destroy: false }, TOKENS.api);
    expect(res.status).toBe(502);
    expect(fence).toHaveBeenCalledOnce();
    expect(h.vault.releases!.renewer.size).toBe(0);
    expect(await rows()).toMatchObject([{ id, status: 'revoked', removal_state: 'requested' }]);
  });

  describe('restart recovery', () => {
    it('keeps tracking a live release whose credential lookup fails transiently', async () => {
      const id = (await release()).json.release_id as string;
      const fresh = new Renewer(h.vault.releases!.d);
      const lookup = vi.spyOn(h.vault.releases!.d.secrets, 'credential');
      lookup.mockRejectedValueOnce(new Error('connection timeout')).mockRejectedValueOnce(new Error('connection timeout'));
      expect(await fresh.loadLive()).toEqual({ loaded: 1, skipped: 0, failed: 0, withdrawn: 0 });
      expect(fresh.size).toBe(1);
      lookup.mockRejectedValue(new Error('connection timeout'));
      const later = new Renewer(h.vault.releases!.d);
      expect(await later.loadLive()).toEqual({ loaded: 0, skipped: 0, failed: 1, withdrawn: 0 });
      // Never dropped: it stays tracked, and its row stays live.
      expect(later.size).toBe(1);
      expect(await rows()).toMatchObject([{ id, status: 'live' }]);
    });

    it('ends a live release whose credential is gone', async () => {
      const id = (await release()).json.release_id as string;
      const fresh = new Renewer(h.vault.releases!.d);
      vi.spyOn(h.vault.releases!.d.secrets, 'credential').mockRejectedValueOnce(
        new VaultError(404, 'credential.not_found', 'credential unavailable'));
      expect(await fresh.loadLive()).toEqual({ loaded: 0, skipped: 1, failed: 0, withdrawn: 0 });
      expect(fresh.size).toBe(0);
      expect(gateway.material.has(id)).toBe(false);
      expect(await rows()).toMatchObject([{ id, status: 'revoked', reason: 'credential.not_found', removal_state: 'acknowledged' }]);
    });
  });
});
