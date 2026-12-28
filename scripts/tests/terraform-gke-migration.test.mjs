import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const tfDir = join(dirname(fileURLToPath(import.meta.url)), '../../deploy/terraform/gcp-gke');

test('the GKE module migrates in a Job before the serving deployment rolls', () => {
  assert.ok(existsSync(join(tfDir, 'migration.tf')), 'migration.tf exists');
  const migration = readFileSync(join(tfDir, 'migration.tf'), 'utf8');
  const workload = readFileSync(join(tfDir, 'workload.tf'), 'utf8');

  assert.match(migration, /resource "kubernetes_manifest" "migration_job"/);
  assert.match(migration, /kind\s*=\s*"Job"/);
  assert.match(migration, /image\s*=\s*var\.image/);
  assert.match(migration, /args\s*=\s*\["migrate"\]/);
  assert.match(migration, /name\s*=\s*"cloud-sql-proxy"[\s\S]*?restartPolicy\s*=\s*"Always"/);
  assert.doesNotMatch(migration, /wait\s*\{/);
  assert.match(migration, /DATABASE_URL/);
  assert.match(workload, /RUNBOOK_MIGRATE_ON_START\s*=\s*"false"/);
  assert.match(workload, /depends_on = \[terraform_data\.core_migration\]/);
});

test('runner rollout waits for its own migration outcome', () => {
  const migration = readFileSync(join(tfDir, 'runner-database.tf'), 'utf8');
  const workload = readFileSync(join(tfDir, 'runner-workloads.tf'), 'utf8');
  assert.doesNotMatch(migration, /wait\s*\{/);
  assert.match(workload, /resource "kubernetes_manifest" "runner" \{[\s\S]*?depends_on = \[\s*terraform_data\.runner_migration,/);
});

test('Google access tokens stay outside Terraform values', () => {
  const provider = readFileSync(join(tfDir, 'main.tf'), 'utf8');
  const checks = readFileSync(join(tfDir, 'migration-checks.tf'), 'utf8');
  assert.doesNotMatch(provider, /data "google_client_config"|\.access_token/);
  assert.match(provider, /command\s*=\s*"gke-gcloud-auth-plugin"/);
  assert.doesNotMatch(checks, /data "external"|\.access_token/);
});
