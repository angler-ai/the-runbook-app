import assert from 'node:assert/strict';

const target = { repository_key: 'github.com/example/runbooks', branch: 'main', folder: 'runbooks/default' };
const source = (slug, title, trigger = 'release') => [
  'apiVersion: therunbook.app/v1',
  'kind: Runbook',
  `metadata: {id: ${slug}, title: ${title}}`,
  'spec:',
  '  triggers:',
  '    webhook:',
  `      - {id: ${trigger}}`,
  '  steps:',
  `    - {id: check, title: ${title}}`,
  '',
].join('\n');

export async function gitSyncScenario(t) {
  const project = { p: t.project };
  const org = { org: t.org };
  const session = await t.browserSession();
  const check = async (status, label, method, path, params, opts) => {
    const response = await t.call('git ' + label, method, path, params, opts);
    assert.equal(response.status, status, `${label}: ${JSON.stringify(response.body)}`);
    return response;
  };
  const tag = (response) => {
    const value = response.headers.get('etag');
    assert.ok(value);
    return value;
  };
  const readPolicy = () => check(200, 'default policy', 'GET', '/v1/orgs/{org}/git-publish-policy', org, { session });
  const push = async (label, commit_sha, files, merge_observations = []) =>
    (await check(200, label, 'POST', '/v1/projects/{p}/sync', project,
      { token: t.service, body: { target, commit_sha, files, merge_observations } })).body;
  const status = (label, p = t.project) => check(200, label, 'GET', '/v1/projects/{p}/git/status', { p });
  const review = (label, batch, sessionOpt = session) =>
    check(200, label, 'GET', '/v1/projects/{p}/git/reviews/{batch}', { ...project, batch }, { session: sessionOpt });
  const decision = (label, batch, etag, body, code = 200, sessionOpt = session) =>
    check(code, label, 'POST', '/v1/projects/{p}/git/reviews/{batch}/decision', { ...project, batch },
      { session: sessionOpt, ifMatch: etag, body });
  const approve = async (label, batch) => {
    const detail = await review(label + ' review', batch);
    assert.equal(detail.body.can_decide, true);
    const result = await decision(label + ' approve', batch, tag(detail), { decision: 'approve' });
    assert.equal(result.body.state, 'published');
  };

  // Seed published and app-only data before exercising the implicit upgrade policy.
  const original = source('git-flow', 'Original');
  const addition = source('git-added', 'App draft');
  const originalFile = { path: 'git-flow.yaml', source: original };
  const addedFile = { path: 'git-added.yaml', source: addition };
  const local = await check(201, 'existing runbook', 'POST', '/v1/projects/{p}/runbooks', project, { body: { source: original } });
  const rb = local.body.runbook_id;
  const published = await check(201, 'existing version', 'POST', '/v1/runbooks/{rb}/versions', { rb },
    { ifMatch: tag(local), body: {} });
  assert.equal(published.body.runbook_version, 1);
  const policy = await readPolicy();
  assert.deepEqual(policy.body, { mode: 'required', revision: 0 });

  const bootstrap = await push('bootstrap repository', 'first', [originalFile]);
  assert.equal(bootstrap.state, 'pending');
  assert.equal(bootstrap.review_url, `/p/${t.project}/git/reviews/${bootstrap.batch_id}`);
  await approve('bootstrap', bootstrap.batch_id);

  const second = await check(201, 'second project', 'POST', '/v1/orgs/{org}/projects', org, {
    body: { slug: 'git-other', title: 'Git other project' },
  });
  assert.equal((await status('other project', second.body.id)).body.last_accepted, null);
  await check(403, 'CI other project denied', 'GET', '/v1/projects/{p}/git/status', { p: second.body.id }, { token: t.service });

  const reportPath = '/v1/projects/{p}/git/proposals/{id}/report';
  const folderQuery = target;
  const createProposal = (label, runbook, etag, proposalSource) =>
    check(201, label, 'POST', '/v1/runbooks/{rb}/git/proposals', { rb: runbook }, {
      ifMatch: etag, body: { source: proposalSource, summary: label }, session,
    });
  const readProposal = (label, runbook, id) =>
    check(200, label, 'GET', '/v1/runbooks/{rb}/git/proposals/{id}', { rb: runbook, id }, { session });
  const deliver = async (label, runbook, id, number) => {
    const list = await check(200, label + ' work', 'GET', '/v1/projects/{p}/git/proposals', project, {
      token: t.service, query: folderQuery,
    });
    const work = list.body.items.find((item) => item.proposal.proposal_id === id);
    assert.ok(work);
    const current = await readProposal(label + ' proposal', runbook, id);
    const delivered = { revision: work.proposal.revision, source_digest: work.proposal.source_digest };
    const report = (suffix, etag, data) => check(200, label + ' ' + suffix, 'POST', reportPath, { ...project, id }, {
      token: t.service, ifMatch: etag, body: { target, revision: delivered.revision, report: data },
    });
    const intent = await report('intent', tag(current), { kind: 'intent', delivery: delivered });
    const receipt = {
      delivered, head_sha: 'a'.repeat(40),
      pull_request: { id: String(number), url: `https://github.com/example/runbooks/pull/${number}` },
    };
    await report('delivered', tag(intent), { kind: 'delivered', receipt });
    return receipt;
  };

  const appDraft = await check(201, 'app only draft', 'POST', '/v1/projects/{p}/runbooks', project, { body: { source: addition } });
  const appRb = appDraft.body.runbook_id;
  const add = await createProposal('add to repository', appRb, tag(appDraft), { kind: 'draft' });
  const addedReceipt = await deliver('app add', appRb, add.body.proposal_id, 11);
  const appPush = await push('app PR merged', 'merged-add', [originalFile, addedFile],
    [{ proposal_id: add.body.proposal_id, receipt: addedReceipt, merge_sha: 'b'.repeat(40) }]);
  assert.equal(appPush.state, 'pending');
  await approve('app add', appPush.batch_id);
  assert.equal((await readProposal('merged add receipt', appRb, add.body.proposal_id)).body.proposal.state, 'merged');
  const appVersion = await check(200, 'app add published', 'GET', '/v1/runbooks/{rb}/versions/{version}', { rb: appRb, version: '1' });
  assert.equal(appVersion.body.source, addition);

  const base = await check(200, 'existing Git version', 'GET', '/v1/runbooks/{rb}/versions/{version}', { rb, version: '1' });
  const changed = source('git-flow', 'Updated', 'next_release');
  const editedFile = { ...originalFile, source: changed };
  const edit = await createProposal('managed edit', rb, tag(base), { kind: 'managed', source: changed });
  const editReceipt = await deliver('managed edit', rb, edit.body.proposal_id, 12);
  const open = (await status('open PR status')).body.active_proposals.items;
  assert.ok(open.some((proposal) => proposal.receipt?.pull_request.url === editReceipt.pull_request.url));
  const merged = await push('managed PR merged', 'merged-edit', [editedFile, addedFile],
    [{ proposal_id: edit.body.proposal_id, receipt: editReceipt, merge_sha: 'c'.repeat(40) }]);
  assert.equal(merged.state, 'pending');
  const batch = merged.batch_id;
  const reviews = await check(200, 'list reviews', 'GET', '/v1/projects/{p}/git/reviews', project);
  assert.ok(reviews.body.items.some((item) => item.position.batch_id === batch));
  const detail = await review('read pending review as PAT', batch, null);
  assert.equal(detail.body.can_decide, false);
  await decision('PAT cannot approve', batch, tag(detail), { decision: 'approve' }, 403, null);
  const item = await check(200, 'item diff', 'GET', '/v1/projects/{p}/git/reviews/{batch}/items/{slug}',
    { ...project, batch, slug: 'git-flow' });
  assert.equal(item.body.baseline_source, original);
  assert.equal(item.body.proposed_source, changed);
  assert.match(item.body.unified_diff, /\+.*Updated/);
  await check(404, 'review hidden in second project', 'GET', '/v1/projects/{p}/git/reviews/{batch}', { p: second.body.id, batch });
  assert.equal((await status('other project still isolated', second.body.id)).body.pending_review, null);
  const start = (label) => check(201, label, 'POST', '/v1/projects/{p}/executions', project, { body: { runbook: 'git-flow' } });
  const trigger = (code, label, slug) => check(code, label, 'POST', '/v1/projects/{p}/runbooks/{rb}/triggers/{trigger}',
    { ...project, rb: 'git-flow', trigger: slug }, { body: {} });

  const oldRun = await start('start while pending');
  assert.equal(oldRun.body.runbook_version_id, base.body.runbook_version_id);
  const oldTrigger = await trigger(201, 'old trigger while pending', 'release');
  assert.equal(oldTrigger.body.execution.runbook_version_id, base.body.runbook_version_id);
  await approve('managed edit', batch);
  const newRun = await start('start after review');
  assert.equal(newRun.body.runbook_version, 2);
  const newTrigger = await trigger(201, 'new trigger after approval', 'next_release');
  assert.equal(newTrigger.body.execution.runbook_version_id, newRun.body.runbook_version_id);
  const pinned = await t.until('git old run stays pinned', 'GET', '/v1/executions/{exe}', { exe: oldRun.body.id },
    (response) => response.body?.status === 'running');
  assert.equal(pinned.status, 200);
  assert.equal(pinned.body.status, 'running');
  assert.equal(pinned.body.runbook_version_id, base.body.runbook_version_id);

  const reject = await push('push to reject', 'bad-content', [{ ...editedFile, source: source('git-flow', 'Reject me') }, addedFile]);
  const rejectReview = await review('read rejected candidate', reject.batch_id);
  const rejected = await decision('reject', reject.batch_id, tag(rejectReview), { decision: 'reject', reason: 'Correct the title' });
  assert.equal(rejected.body.state, 'rejected');
  assert.equal(rejected.body.disposition_reason, 'Correct the title');
  assert.equal((await start('start after rejection')).body.runbook_version, 2);
  const correctedFile = { ...editedFile, source: source('git-flow', 'Corrected') };
  const correction = await push('correction push', 'new-content', [correctedFile, addedFile]);
  await approve('correction', correction.batch_id);

  await check(200, 'detach', 'POST', '/v1/runbooks/{rb}/detach', { rb }, { session });
  assert.ok((await status('detached status')).body.detached_runbooks.items.some((entry) => entry.runbook_id === rb));
  const draft = await check(200, 'detached draft', 'GET', '/v1/runbooks/{rb}/draft', { rb });
  const detachedText = source('git-flow', 'Detached local edit');
  const saved = await check(200, 'detached draft save', 'PATCH', '/v1/runbooks/{rb}/draft', { rb },
    { ifMatch: tag(draft), body: { source: detachedText } });
  await check(201, 'publish detached locally', 'POST', '/v1/runbooks/{rb}/versions', { rb },
    { ifMatch: tag(saved), body: {} });
  const version = await check(200, 'detached source', 'GET', '/v1/runbooks/{rb}/versions/{version}', { rb, version: '4' });
  const detached = await createProposal('propose detached version', rb, tag(version),
    { kind: 'version', version_id: version.body.runbook_version_id });
  const detachedWork = await readProposal('detached proposal source', rb, detached.body.proposal_id);
  assert.equal(detachedWork.body.source, detachedText);
  await check(200, 'cancel undelivered proposal', 'DELETE', '/v1/runbooks/{rb}/git/proposals/{id}',
    { rb, id: detached.body.proposal_id }, { session, ifMatch: tag(detachedWork) });
  const adoption = await push('adoption push', 're-adopt', [{ ...correctedFile, source: detachedText }, addedFile]);
  await approve('re-adoption', adoption.batch_id);
  assert.equal((await status('re-adopted status')).body.detached_runbooks.items.length, 0);
  const adopted = await t.until('git same re-adopted identity', 'GET', '/v1/runbooks/{rb}', { rb },
    (response) => response.body?.last_run?.status === 'running');
  assert.equal(adopted.status, 200);
  assert.equal(adopted.body.last_run.status, 'running');
  assert.equal(adopted.body.origin, 'git');

  const off = await check(200, 'turn approval off', 'PUT', '/v1/orgs/{org}/git-publish-policy', org,
    { session, ifMatch: tag(policy), body: { mode: 'off' } });
  assert.equal(off.body.mode, 'off');
  const immediate = await push('immediate push', 'immediate', [correctedFile, addedFile]);
  assert.equal(immediate.state, 'published');
  assert.equal((await start('start after immediate push')).body.runbook_version_id,
    immediate.runbooks.find((entry) => entry.slug === 'git-flow').runbook_version_id);
}
