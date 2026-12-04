// The release calls this after building digest-preserving OCI archives.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const [version, archiveDirectory, registry, output] = process.argv.slice(2);
if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version ?? '') || !archiveDirectory || !registry || !output) {
  throw new Error('Usage: function-image-catalog.mjs VERSION OCI_DIRECTORY REGISTRY_PREFIX OUTPUT');
}
const environment_version = version.split('.').map(Number).reduce((n, part) => n * 1000 + part);
const runtimes = [
  ['python312', 'python@3.12', '3.12.16', '/usr/local/bin/python3', true],
  ['python313', 'python@3.13', '3.13.18', '/usr/local/bin/python3', false],
  ['node24', 'node@24', '24.12.0', '/usr/local/bin/node', false],
  ['node26', 'node@26', '26.8.1', '/usr/local/bin/node', true],
];
const entries = runtimes.map(([kind, profile, release, interpreter_path, isDefault]) => {
  const image_digest = execFileSync(process.execPath, ['scripts/release/release.mjs', 'oci-digest',
    `${archiveDirectory}/function-${kind}.tar`], { encoding: 'utf8' }).trim();
  if (!/^sha256:[0-9a-f]{64}$/.test(image_digest)) throw new Error('invalid function image archive digest');
  return {
    name: profile, image: `${registry}-${kind}@${image_digest}`,
    pin: { environment_id: `builtin:${profile}`, environment_version, profile, release, image_digest },
    runtime: { profile, release, interpreter_path }, status: 'available', default: isDefault,
  };
});
writeFileSync(output, JSON.stringify(entries, null, 2) + '\n');
for (let i = 0; i < runtimes.length; i++) {
  process.stdout.write(`${runtimes[i][0]}=${entries[i].pin.image_digest}\n`);
}
