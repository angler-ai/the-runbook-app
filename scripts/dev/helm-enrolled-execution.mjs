// Drive the authenticated API with the session redeemed by the enrolled smoke.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';

const [directory, port] = process.argv.slice(2);
const origin = process.env.SMOKE_ORIGIN;
const { hostname, port: httpsPort } = new URL(origin);
const plan = JSON.parse(readFileSync(`${directory}/bundle/enrollment.json`, 'utf8'));
const project = `/v1/projects/${plan.project_id}`;
const cookie = `${directory}/session`;

function request(method, path, body, headers = {}) {
  const args = ['--silent', '--show-error', '--max-time', '20', '--cacert', `${directory}/tls.crt`,
    '--connect-to', `${hostname}:${httpsPort}:127.0.0.1:${port}`, '--cookie', cookie, '--cookie-jar', cookie,
    '--request', method, '--header', `Origin: ${origin}`, '--header', 'X-Runbook-CSRF: 1',
    '--header', `Idempotency-Key: ${randomUUID()}`, '--dump-header', `${directory}/headers`, '--write-out', '\n%{http_code}'];
  for (const [name, value] of Object.entries(headers)) args.push('--header', `${name}: ${value}`);
  if (body !== undefined) args.push('--header', 'Content-Type: application/json', '--data-binary', '@-');
  args.push(`${origin}${path}`);
  const response = execFileSync('curl', args, { encoding: 'utf8', input: body === undefined ? undefined : JSON.stringify(body) });
  const status = Number(response.slice(-3));
  const payload = JSON.parse(response.slice(0, -4) || '{}');
  if (status < 200 || status >= 300) throw new Error(`${method} ${path}: HTTP ${status} ${payload.error?.code ?? payload.code ?? ''}`);
  return payload;
}

function totp(uri) {
  const encoded = new URL(uri).searchParams.get('secret');
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let buffer = 0;
  let bits = 0;
  const key = [];
  for (const c of encoded.replace(/=+$/, '')) {
    const digit = alphabet.indexOf(c);
    assert.ok(digit >= 0, 'the test authenticator returned a base32 secret');
    buffer = (buffer << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      key.push((buffer >> bits) & 255);
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const mac = createHmac('sha1', Buffer.from(key)).update(counter).digest();
  return String((mac.readUInt32BE(mac.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

const enrollment = request('POST', '/api/auth/two-factor/enable', {});
request('POST', '/api/auth/two-factor/verify-totp', { code: totp(enrollment.totpURI) });
// First enrollment is not MFA step-up. Prove the newly enrolled factor
// through the ordinary one-use backup-code flow before protected writes.
request('POST', '/api/auth/two-factor/verify-backup-code', { code: enrollment.backupCodes[0] });
const policy = request('GET', `${project}/function-policy`);
request('PUT', `${project}/function-policy`, {
  enabled: true, group_id: plan.native.group_id, editors_can_publish: false,
}, { 'If-Match': `"function-policy-${policy.revision}"` });

const source = `apiVersion: therunbook.app/v1
kind: Runbook
metadata: {id: helm-execution, title: Helm execution}
spec:
  steps:
    - id: smoke
      title: Smoke test
      timeout: 30s
      run:
        runtime: python@3.12
        inputs: {}
        script: |
          import json
          print(json.dumps({"outputs": {"answer": 42}}))
      outputs:
        answer: {type: integer, required: true}
${process.env.NODE_FUNCTION_IMAGE ? `    - id: typescript
      title: TypeScript test
      timeout: 30s
      run:
        runtime: node@26
        inputs: {}
        script: |
          const answer: number = 43;
          console.log(JSON.stringify({ outputs: { answer } }));
      outputs:
        answer: {type: integer, required: true}
` : ''}  outputs:
    answer: "${'${{ steps.smoke.outputs.answer }}'}"
`;
const { runbook_id: runbook } = request('POST', `${project}/runbooks`, { source });
assert.ok(runbook);
request('GET', `/v1/runbooks/${runbook}/draft`);
const etag = /^etag: (.+)\r?$/im.exec(readFileSync(`${directory}/headers`, 'utf8'))?.[1]?.trim();
assert.ok(etag, 'draft response provides an ETag');
const publication = await wait(() => {
  const review = request('POST', `/v1/runbooks/${runbook}/publish-review`, {}, { 'If-Match': etag });
  if (review.review_token) return review;
  if (review.blockers?.length && review.blockers.every(({ code }) => code === 'spec.function_runner_unavailable')) return false;
  throw new Error(`publication blocked: ${JSON.stringify(review.blockers?.length ? review.blockers : review.diagnostics)}`);
}, 'runner function capability heartbeat');
request('POST', `/v1/runbooks/${runbook}/publish-review/confirm`, { review_token: publication.review_token }, { 'If-Match': etag });

const webhook = `"""runbook-function:v1
inputs:
  event:
    type: object
    required: true
    properties:
      id: {type: string, required: true}
      type: {type: string, required: true}
      version: {type: integer, required: true}
      created_at: {type: datetime, required: true}
      project: {type: string, required: true}
      execution_id: {type: string, required: true}
      runbook_id: {type: string, required: true}
      status: {type: string, required: true}
      step_run_id: {type: string}
      runbook_slug: {type: string}
      runbook_title: {type: string}
      run_title: {type: string}
      run_web_url: {type: string}
      failed_step_path: {type: string}
      failed_step_title: {type: string}
      terminal_error_code: {type: string}
      terminal_error_message: {type: string}
outputs: {}
connections: []
"""
import json
import runbook_http
report = runbook_http.source_execution_report()
assert '"answer": 42' in json.dumps(report)
print(json.dumps({"outputs": {}}))
`;
request('POST', `${project}/functions`, { path: 'helm-webhook.py', source: webhook });
const review = request('POST', `${project}/webhook-targets/function-review`, {
  name: 'Helm smoke webhook', function_name: 'helm-webhook', runtime: 'python@3.12',
  events: ['execution.completed'], runbooks: [runbook], read_source_execution: true,
});
request('POST', `${project}/webhook-targets/function-review/confirm`, { review_id: review.id });

async function wait(check, description) {
  const deadline = Date.now() + 90_000;
  do {
    const result = check();
    if (result) return result;
    await setTimeout(1000);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

const run = request('POST', `${project}/executions`, { runbook });
assert.ok(run.id);
const execution = await wait(() => {
  const result = request('GET', `/v1/executions/${run.id}`);
  if (['failed', 'cancelled'].includes(result.status)) throw new Error(`Native execution ${result.status}`);
  return result.status === 'succeeded' && result;
}, 'native function step');
assert.equal(execution.status, 'succeeded');
const report = request('GET', `/v1/executions/${run.id}/report`);
assert.match(JSON.stringify(report), /"answer":42/);
if (process.env.NODE_FUNCTION_IMAGE) assert.match(JSON.stringify(report), /"answer":43/);
const isolation = process.env.SANDBOX_ISOLATION ?? 'gvisor';
const status = request('GET', `/v1/orgs/${plan.org_id}/runner`);
assert.equal(status.runners.find(({ kind }) => kind === 'native').sandbox_isolation, isolation);
assert.equal(status.warnings?.length ?? 0, isolation === 'standard' ? 1 : 0);
await wait(() => {
  const { items } = request('GET', `${project}/function-invocations`);
  const matching = items.filter(({ function_name: name }) => name === 'helm-webhook');
  assert.ok(matching.length <= 1, 'one webhook invocation per completion');
  if (matching[0]?.delivery.state === 'failed') throw new Error(`Webhook delivery failed: ${matching[0].delivery.failure}`);
  return matching[0]?.delivery.state === 'delivered' && matching[0];
}, 'function webhook with vault-mediated source read');
await wait(() => {
  const pods = JSON.parse(execFileSync('kubectl', ['-n', 'enrolled-sandboxes', 'get', 'pod', '-o', 'json']));
  return pods.items.length === 0;
}, 'sandbox cleanup');
console.log('Native function step returned 42 and the webhook read its source run through the gateway and vault.');
