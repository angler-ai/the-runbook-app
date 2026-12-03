import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const doc = (name) => read(`site/src/content/docs/runner/${name}.mdx`);

test('both Anthropic platforms ship in this release and the docs say how to set up Claude on Google Cloud', () => {
  for (const name of ['anthropic', 'gke', 'models', 'setup']) {
    assert.doesNotMatch(doc(name), /coming in v0\.2\.1|phase 2 runtime|not available in v0\.2\.0/i, name);
  }
  const google = doc('anthropic').split('## Set up Claude on Google Cloud')[1]?.split('\n## ')[0] ?? '';
  assert.match(google, /Marketplace/);
  assert.match(google, /claude\.googleapis\.com/);
  assert.match(google, /wrkspc_/);
  assert.match(google, /roles\/claude\.user/);
  assert.match(google, /platform = "google-cloud"/);
  assert.match(google, /FQDN network policy/);
  assert.match(google, /restricted VIP/);
  assert.match(doc('gke'), /platform\s+= "google-cloud"/);
});

test('the FQDN network policy prerequisite is in the GKE guide and the module README', () => {
  assert.match(doc('gke'), /Enable FQDN network policy on the cluster/);
  assert.match(read('deploy/terraform/gcp-gke/README.md'), /Enable GKE FQDN Network Policy on the existing cluster before enabling the\s+Anthropic runner/);
});

test('the Claude API key is shared with no project and a step narrowing its network narrows the cloud sandbox', () => {
  const anthropic = doc('anthropic');
  assert.match(anthropic, /share it with no project/);
  assert.match(anthropic, /`catalog\.provider_key_shared`/);
  assert.match(anthropic, /even when unrestricted network is on/);
  assert.match(anthropic, /A step that narrows its network stays limited/);
});
