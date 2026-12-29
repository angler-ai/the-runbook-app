import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ociDigest } from '../release/release.mjs';

const index = 'application/vnd.oci.image.index.v1+json';
const manifest = 'application/vnd.oci.image.manifest.v1+json';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('merge both native OCI images with their original attestation descriptors and blobs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'release-oci-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const expected = [];
  for (const architecture of ['amd64', 'arm64']) {
    const root = join(dir, architecture);
    mkdirSync(join(root, 'blobs/sha256'), { recursive: true });
    const blob = (value, mediaType) => {
      const text = JSON.stringify(value);
      writeFileSync(join(root, 'blobs/sha256', hash(text)), text);
      return { mediaType, digest: 'sha256:' + hash(text), size: Buffer.byteLength(text) };
    };
    const image = { ...blob({ architecture }, manifest), platform: { os: 'linux', architecture } };
    const attestation = { ...blob({ sbom: architecture }, manifest), platform: { os: 'unknown', architecture: 'unknown' },
      annotations: { 'vnd.docker.reference.type': 'attestation-manifest', 'vnd.docker.reference.digest': image.digest } };
    const descriptor = blob({ schemaVersion: 2, mediaType: index, manifests: [image, attestation] }, index);
    descriptor.annotations = { 'org.opencontainers.image.ref.name': '0.7.1',
      'org.opencontainers.image.created': architecture === 'amd64' ? '2026-12-28T10:00:00Z' : '2026-12-28T10:00:07Z' };
    writeFileSync(join(root, 'index.json'), JSON.stringify({ schemaVersion: 2, manifests: [descriptor] }));
    writeFileSync(join(root, 'oci-layout'), '{"imageLayoutVersion":"1.0.0"}');
    execFileSync('tar', ['-cf', root + '.tar', '-C', root, 'oci-layout', 'index.json', 'blobs']);
    expected.push(image, attestation);
  }
  const out = join(dir, 'merged.tar');
  const merge = (arm) => execFileSync('python3', [fileURLToPath(new URL('../release/merge-oci.py', import.meta.url)),
    join(dir, 'amd64.tar'), join(dir, arm + '.tar'), out], { stdio: 'pipe' });
  merge('arm64');
  // skopeo can't unpack the archive without root when these are missing.
  assert.deepEqual(execFileSync('tar', ['-tf', out], { encoding: 'utf8' }).split('\n').slice(0, 2), ['blobs/', 'blobs/sha256/']);
  const read = (name) => execFileSync('tar', ['-xOf', out, name]);
  const blob = (digest) => {
    const bytes = read(digest.replace('sha256:', 'blobs/sha256/'));
    assert.equal('sha256:' + hash(bytes), digest);
    return JSON.parse(bytes);
  };
  assert.deepEqual(blob(ociDigest(out)).manifests, expected);
  assert.equal(JSON.parse(read('index.json')).manifests[0].annotations['org.opencontainers.image.ref.name'], '0.7.1');
  for (const { digest } of expected) blob(digest);
  assert.throws(() => merge('amd64'), /arm64/);
});
