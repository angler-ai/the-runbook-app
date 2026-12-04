import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { startSignInStack, startWorker, unzip } from './harness.mjs';

// cloudflare/README.md §16 documents the Paid defaults: 1,000 D1 queries
// and 10,000 subrequests per invocation. Count each batched statement
// conservatively and leave headroom for the rest of the request.
const PAID_D1_LIMIT = 1_000;
const PAID_SUBREQUEST_LIMIT = 10_000;

function assertStorageCost(t, response, label, maxR2) {
  const d1 = Number(response.headers.get('x-test-d1-statements'));
  const r2 = Number(response.headers.get('x-test-r2-operations'));
  t.diagnostic(`${label}: ${d1} D1 statements, ${r2} R2 operations`);
  assert.ok(d1 > 0 && d1 <= 100 && d1 < PAID_D1_LIMIT, `${label}: D1 ${d1}`);
  assert.ok(r2 > 0 && r2 <= maxR2, `${label}: R2 ${r2}`);
  assert.ok(d1 + r2 < PAID_SUBREQUEST_LIMIT, label);
}

const JSON_BODY_BYTES = 2 * 1_048_576 + 65_536;

async function gitProject(t, vars = {}) {
  const BOOTSTRAP_SECRET = randomBytes(24).toString('hex');
  const email = 'owner@example.test';
  const stack = await startSignInStack({ countStorage: true, vars: { BOOTSTRAP_SECRET, ...vars } });
  t.after(() => stack.dispose());

  const post = (path, body, headers = {}) => stack.fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: stack.origin, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const read = async (response, status = 200) => {
    const body = await response.text();
    assert.equal(response.status, status, body.slice(0, 1500));
    return JSON.parse(body);
  };
  const boot = await read(await post('/internal/bootstrap', {
    organization: 'Acme', user_name: 'Owner', project_slug: 'ops', owner_email: email,
  }, { 'x-bootstrap-secret': BOOTSTRAP_SECRET }), 201);

  await read(await post('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' }));
  const code = (await stack.mail()).find((mail) => mail.to === email)?.code;
  assert.match(code ?? '', /^\d{6}$/);
  const signed = await post('/api/auth/sign-in/email-otp', { email, otp: code });
  assert.equal(signed.status, 200, await signed.clone().text());
  const cookie = signed.headers.getSetCookie()
    .find((line) => line.startsWith('__Host-runbook.session_token='))?.split(';')[0];
  assert.ok(cookie);

  const project = `/v1/projects/${boot.project_id}`;
  const bearer = { authorization: `Bearer ${boot.personal_token}` };
  const push = async (payload, key, maxR2) => {
    const response = await post(`${project}/sync`, payload, {
      ...bearer, 'idempotency-key': key,
    });
    const staged = await read(response);
    if (maxR2 !== undefined) assertStorageCost(t, response, key, maxR2);
    return staged;
  };
  const approve = async (batch, key, maxR2) => {
    const path = `${project}/git/reviews/${batch.batch_id}`;
    const review = await stack.fetch(path, { headers: bearer });
    assert.equal((await read(review)).items.length, batch.runbooks.length);
    const etag = review.headers.get('etag');
    assert.ok(etag);
    const response = await post(`${path}/decision`, { decision: 'approve' }, {
      cookie, 'x-runbook-csrf': '1', 'if-match': etag, 'idempotency-key': key,
    });
    assert.equal((await read(response)).state, 'published');
    if (maxR2 !== undefined) assertStorageCost(t, response, key, maxR2);
  };
  return { stack, boot, push, approve };
}

const manifest = (commit, title, count) => ({
  branch: 'main',
  commit_sha: commit.repeat(40),
  files: Array.from({ length: count }, (_, i) => ({
    path: `check-${i}.yaml`,
    source: `apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: check-${i}, title: ${title}}\nspec: {steps: [{id: verify, title: Verify}]}\n`,
  })),
});

test('workerd stages and approves 500 Git updates at the JSON body limit', async (t) => {
  const { stack, push, approve } = await gitProject(t);
  const count = async (sql) => (await stack.db.prepare(sql).first()).n;

  const initial = await push(manifest('a', 'Initial', 500), 'create', 8);
  assert.equal(initial.state, 'pending');
  assert.equal(initial.runbooks.length, 500);
  // Each catalog version stores its own source and snapshot. Reading the
  // review bodies must add only a few pack reads to those 1,000 writes.
  await approve(initial, 'approve-create', 1_008);

  // The effective raw-source ceiling depends on JSON overhead. Distribute
  // comments to hit the exact HTTP body limit while every file stays small.
  const update = manifest('b', 'Updated', 500);
  for (const file of update.files) file.source += '#';
  let remaining = JSON_BODY_BYTES - Buffer.byteLength(JSON.stringify(update));
  for (const [i, file] of update.files.entries()) {
    const bytes = Math.floor(remaining / (update.files.length - i));
    file.source += 'x'.repeat(bytes);
    remaining -= bytes;
  }
  const payload = JSON.stringify(update);
  assert.equal(Buffer.byteLength(payload), JSON_BODY_BYTES);
  // Updates fetch 500 baseline sources. The staging writes use packs.
  const staged = await push(payload, 'update', 508);
  assert.equal(staged.state, 'pending');
  assert.equal(staged.runbooks.length, 500);
  assert.ok(staged.runbooks.every((item) => item.action === 'update'));
  assert.equal(await count('SELECT count(*) n FROM runbook_version WHERE number=2'), 0);

  await approve(staged, 'approve-update', 1_008);
  assert.equal(await count('SELECT count(*) n FROM runbook_version WHERE number=2'), 500);
  assert.equal(await count('SELECT count(*) n FROM git_sync_item WHERE published_version_number=2'), 500);
});

test('workerd archives published Git provenance and excludes pending review data', async (t) => {
  const secret = randomBytes(24).toString('hex');
  const vars = { RUNBOOK_OPERATOR_SECRET: secret };
  const { stack, boot, push, approve } = await gitProject(t, vars);
  const headers = { 'x-runbook-operator-secret': secret };
  const exportPath = `/internal/portable/export?org=${boot.org_id}&project=${boot.project_id}`;
  const exportZip = async (worker) => {
    const res = await worker.fetch(exportPath, { headers });
    assert.equal(res.status, 200, await res.clone().text());
    return res.arrayBuffer();
  };
  const files = (archive) => {
    const contents = unzip(archive);
    contents.delete('manifest.json');
    return contents;
  };
  const target = {
    repository_key: 'github.com/example/archive', branch: 'main', folder: 'runbooks/ops',
  };
  const published = { ...manifest('a', 'Published', 1), target };
  await approve(await push(published, 'publish'), 'approve');
  const before = files(await exportZip(stack));
  const { version } = JSON.parse(before.get('runbook_versions.ndjson').toString());
  assert.equal(version.commit_sha, published.commit_sha);
  assert.equal(version.branch, published.branch);
  assert.equal(version.source, published.files[0].source);

  const pending = await push({ ...manifest('b', 'Private review draft', 1), target }, 'pending');
  assert.equal(pending.state, 'pending');
  const archive = await exportZip(stack);
  assert.deepEqual(files(archive), before);

  const restored = await startWorker({ faults: false, vars });
  t.after(() => restored.dispose());
  const result = await restored.fetch('/internal/portable/import', {
    method: 'POST', headers, body: archive,
  });
  assert.equal(result.status, 201, await result.text());
  assert.deepEqual(files(await exportZip(restored)), before);
  const db = await restored.mf.getD1Database('DB');
  for (const table of ['git_sync_batch', 'git_sync_item', 'git_proposal', 'git_audit']) {
    assert.equal((await db.prepare(`SELECT count(*) AS n FROM ${table}`).first()).n, 0, table);
  }
});
