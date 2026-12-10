// Check the chart's vault init and read-only mount in the already configured
// disposable cluster. No vault or core database credentials are needed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateLocalKeyFile, LocalKek } from '../../runner/packages/vault/src/kek/local.ts';
import { native } from '../tests/fixtures/helm-values.mjs';

assert.ok(process.env.KUBECONFIG, 'point KUBECONFIG at the disposable kind cluster');
assert.match(process.env.RUNNER_IMAGE ?? '', /^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/);
native.global.images.runner = process.env.RUNNER_IMAGE;
const helm = execFileSync('helm', ['template', 'pilot', 'deploy/helm/runbook', '-n', 'trusted', '-f', '-'],
  { input: JSON.stringify(native) });
const vault = JSON.parse(execFileSync('yq', ['-o=json', 'select(.kind == "Deployment" and .metadata.name == "pilot-runbook-vault")', '-'],
  { input: helm, encoding: 'utf8' }));
const pod = vault.spec.template.spec;
const container = pod.containers[0];
const path = '/runbook/kek/kek.json';
const dir = mkdtempSync(join(tmpdir(), 'helm-vault-'));
const file = join(dir, 'kek.json');
const kubectl = (args, input) => execFileSync('kubectl', ['-n', 'trusted', ...args], { input, encoding: 'utf8' });
try {
  await generateLocalKeyFile(file);
  const kek = await LocalKek.open(file);
  const { key } = kek.describe();
  const fixture = Buffer.alloc(32, 1);
  const { wrapped, kekRef } = await kek.wrap(fixture, { use: 'helm-smoke' });
  kubectl(['create', 'secret', 'generic', 'vault-kek', `--from-file=kek.json=${file}`]);

  const probe = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: 'vault-copy-probe' },
    spec: {
      backoffLimit: 0,
      activeDeadlineSeconds: 90,
      template: { spec: {
        ...pod,
        restartPolicy: 'Never',
        volumes: pod.volumes.filter(({ name }) => name.startsWith('kek')),
        containers: [{
          name: 'probe',
          image: container.image,
          securityContext: container.securityContext,
          volumeMounts: container.volumeMounts.filter(({ name }) => name === 'kek'),
          command: ['node', '--input-type=module', '-e'],
          args: [`
            import assert from 'node:assert/strict';
            import { access, stat, chmod } from 'node:fs/promises';
            import { LocalKek } from '@runbook/runner-vault/kek/local';
            const path = ${JSON.stringify(path)};
            assert.equal((await stat(path)).mode & 0o777, 0o600);
            assert.equal((await stat(path)).uid, 10001);
            await assert.rejects(access('/runbook/kek-source/kek.json'));
            await assert.rejects(chmod(path, 0o640), { code: 'EROFS' });
            const local = await LocalKek.open(path);
            const decoded = await local.unwrap(Buffer.from('${wrapped.toString('base64')}', 'base64'),
              '${kekRef}', { use: 'helm-smoke' });
            assert.deepEqual(decoded, Buffer.alloc(32, 1));
            const { key, version } = local.describe();
            process.stdout.write(JSON.stringify({ key, version }));
          `],
        }],
      } },
    },
  };
  function verify(version) {
    kubectl(['create', '-f', '-'], JSON.stringify(probe));
    kubectl(['wait', '--for=condition=complete', 'job/vault-copy-probe', '--timeout=100s']);
    assert.deepEqual(JSON.parse(kubectl(['logs', 'job/vault-copy-probe', '-c', 'probe'])), { key, version });
    kubectl(['delete', 'job', 'vault-copy-probe', '--wait', '--timeout=30s']);
  }
  verify('1');
  await kek.rotate();
  kubectl(['replace', '-f', '-'], kubectl(['create', 'secret', 'generic', 'vault-kek',
    `--from-file=kek.json=${file}`, '--dry-run=client', '-o', 'json']));
  verify('2');
  console.log('Vault init exposed a read-only owner-only copy and opened pre-rotation ciphertext after restart.');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
