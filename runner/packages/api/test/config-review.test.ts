import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrate, MIGRATIONS_DIR } from '@runbook/runner-shared/db';
import { TEST_DATABASE_URL } from '@runbook/runner-shared/test-utils/pg';
import { expect, it } from 'vitest';
import { publicRoutesDocument } from '@runbook/runner-shared/contracts/public';
import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { authorize } from '../src/authorize.ts';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';

it('accounts for every write without changing the legacy MFA allow-list', () => {
  const writes = publicRoutesDocument().routes.filter(r => r.method !== 'GET');
  expect(writes).toHaveLength(47);
  const expected = new Set([
    ...['groups', 'providers', 'profiles', 'mcp-servers', 'credentials', 'environments',
      'projects/{project_id}/agents'].flatMap(base => ['POST ' + base, 'PATCH ' + base + '/{}']),
    'POST projects/{project_id}/agents/{}/pause', 'POST mcp-servers/{}/pin',
    'PUT policy', 'PUT environment-registries',
  ]);
  for (const r of writes) {
    const key = r.method + ' ' + r.path.slice('/runner/v1/'.length).replace(/\{(?!project_id)[^}]+\}/g, '{}');
    expect(r.config_review, key).toBe(expected.delete(key) ? 'conditional' : undefined);
    if (r.config_review) expect(r.sensitive && !r.core_only).toBe(true);
    if (key.endsWith('/pin') || key.endsWith('/discover')) expect(r.mfa_proposal).toBeUndefined();
  }
  expect([...expected]).toEqual([]);
});

it('preserves editor proposal rights and forbids approval by any agent credential', () => {
  const actor: UserAssertionClaims = {
    iss: 'core', aud: 'runner:i', org_id: 'o', user_id: 'u', jti: 'j', iat: 0, exp: 60,
    htm: 'POST', htu: '/', bh: '', scopes: ['runner:admin'], principal: 'agent',
    org_role: 'owner', project_roles: { p: 'editor', q: 'admin' },
  };
  expect(authorize(actor, 'widen', { kind: 'agent', projectId: 'p' })).toBe('proposal');
  expect(authorize(actor, 'operate', { kind: 'agent', projectId: 'p' })).toBe('deny');
  expect(authorize(actor, 'widen', { kind: 'agent', projectId: 'other' })).toBe('deny');
  for (const credential_id of ['original', 'second']) {
    const claims: UserAssertionClaims = { ...actor, config_review: {
      protocol: 'config_review_v1', credential_id, interaction: 'pat', policy_revision: 1,
      agent_config: 'auto', method: 'POST', target: '/runner/v1/proposals/a/approve', idempotency_key: 'key',
    } };
    expect(authorize(claims, 'approve', { kind: 'agent', projectId: 'q' })).toBe('deny');
    expect(authorize(claims, 'approve', { kind: 'org' })).toBe('deny');
  }
});

it.skipIf(!hasTestDatabase)('limits receipt writes and keeps reviewed intent immutable', async () => {
  const db = await createTestDatabase();
  try {
    for (const role of ['api', 'vault'] as const) {
      const pool = db.pool(role);
      await pool.query(`INSERT INTO config_receipts(org_id,install_id,credential_id,operation_key,request_hash)
        VALUES ('o','i',$1,'k','h')`, [role]);
      await expect(pool.query("UPDATE config_receipts SET request_hash='other'")).rejects.toMatchObject({ code: '42501' });
      await expect(pool.query("UPDATE config_proposal_details SET intent='{}'")).rejects.toMatchObject({ code: '42501' });
      await expect(pool.query('DELETE FROM config_receipts')).rejects.toMatchObject({ code: '42501' });
    }
    await expect(db.pool('vault').query('SELECT * FROM config_sync')).rejects.toMatchObject({ code: '42501' });
    for (const role of ['worker', 'scheduler'] as const) {
      await expect(db.pool(role).query('SELECT * FROM config_proposal_details')).rejects.toMatchObject({ code: '42501' });
    }
  } finally { await db.drop(); }
});

it.skipIf(!hasTestDatabase)('expands while legacy proposal and credential writers hold locks', async () => {
  const old = await mkdtemp(join(process.cwd(), '.config-migrations-'));
  try {
    const files = (await readdir(MIGRATIONS_DIR)).filter(f => /^\d{4}_.*\.sql$/.test(f));
    const expansion = files.find(f => f.endsWith('_config_review.sql'))!;
    for (const file of files.filter(f => f < expansion)) {
      await copyFile(new URL(file, MIGRATIONS_DIR), join(old, file));
    }
    const db = await createTestDatabase({
      async beforeMigrate(client) {
        const url = new URL(TEST_DATABASE_URL!);
        url.pathname = (await client.query('SELECT current_database() AS name')).rows[0].name;
        await migrate(url.toString(), pathToFileURL(old + sep));
        await client.query(`BEGIN; SET LOCAL ROLE rb_api;
          INSERT INTO proposals(id,kind,target_type,diff,proposed_by,expires_at)
          VALUES ('old','credential.change','credential','{}','u',now());
          SELECT pg_advisory_xact_lock(hashtextextended('c',7419006));
          INSERT INTO credentials(id,org_id,name,type,config,binding) VALUES ('c','o','c','secret','{}','{}')`);
        url.searchParams.set('options', '-c lock_timeout=500ms');
        await copyFile(new URL(expansion, MIGRATIONS_DIR), join(old, expansion));
        expect(await migrate(url.toString(), pathToFileURL(old + sep))).toEqual([expansion.slice(0, -4)]);
        await client.query("UPDATE proposals SET status='approved' WHERE id='old'; COMMIT");
      },
    });
    try {
      expect((await db.pool('api').query("SELECT status FROM proposals WHERE id='old'")).rows)
        .toEqual([{ status: 'approved' }]);
    } finally { await db.drop(); }
  } finally { await rm(old, { recursive: true, force: true }); }
});
