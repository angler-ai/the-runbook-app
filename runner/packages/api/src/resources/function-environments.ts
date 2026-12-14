import type pg from 'pg';
import type { CapabilityVerifier } from '@runbook/runner-shared/capability';
import type { EnvironmentConfig } from '@runbook/runner-shared/contracts/environments';
import { FUNCTION_LIMITS, pinnedImage, record, sameEnvironment, validEnvironmentPin, validRuntime,
  type FunctionCatalogEntry, type FunctionSandboxEnvironment } from '@runbook/runner-shared/contracts/function';
import { HttpError, type Route } from '@runbook/runner-shared/http';
import { approvedImage, clusterApproved, registryList } from './environments.ts';

interface Installed extends FunctionCatalogEntry, FunctionSandboxEnvironment {}

export function builtinFunctions(raw: string | undefined): Installed[] {
  if (!raw) return [];
  const entries: unknown = JSON.parse(raw);
  if (!Array.isArray(entries) || entries.length > 64) throw new Error('invalid RUNNER_FUNCTION_IMAGES');
  const ids = new Set<string>();
  return entries.map((entry: unknown) => {
    if (!record(entry) || !validEnvironmentPin(entry.pin) || !validRuntime(entry.runtime) ||
      typeof entry.image !== 'string' || !pinnedImage.test(entry.image) || !entry.image.endsWith(`@${entry.pin.image_digest}`) ||
      entry.runtime.profile !== entry.pin.profile || entry.runtime.release !== entry.pin.release ||
      !entry.pin.environment_id.startsWith('builtin:') || entry.name !== entry.pin.profile ||
      !['available', 'deprecated', 'retired'].includes(String(entry.status)) ||
      (entry.default !== undefined && typeof entry.default !== 'boolean') ||
      (entry.timeout_s !== undefined && (!Number.isSafeInteger(entry.timeout_s) || Number(entry.timeout_s) < 1 || Number(entry.timeout_s) > 300)) ||
      (entry.status === 'deprecated' && (typeof entry.replacement !== 'string' ||
        typeof entry.removal_at !== 'string' || !Number.isFinite(Date.parse(entry.removal_at))))) throw new Error('invalid RUNNER_FUNCTION_IMAGES entry');
    const id = JSON.stringify([entry.pin.environment_id, entry.pin.environment_version]);
    if (ids.has(id)) throw new Error('duplicate function Environment version');
    ids.add(id);
    const status = entry.status as Installed['status'];
    return { image: entry.image, name: entry.pin.profile, pin: entry.pin, runtime: entry.runtime,
      status: status === 'retired' || !clusterApproved(entry.image) ? 'retired' : status,
      timeout_s: Number(entry.timeout_s ?? FUNCTION_LIMITS.timeoutMs / 1000), vcpu: 1, egress: null,
      ...(typeof entry.replacement === 'string' && { replacement: entry.replacement }),
      ...(typeof entry.removal_at === 'string' && { removal_at: entry.removal_at }),
      ...(entry.default === true && { default: true }),
    };
  });
}

export async function functionCatalog(db: pg.Pool, org: string) {
  // Re-read the live registry policy and immutable versions on every check.
  const builtins = builtinFunctions(process.env.RUNNER_FUNCTION_IMAGES);
  const [allowed, versions] = await Promise.all([registryList(db, org), db.query<{
    id: string; name: string; deleted_at: Date | null; version: number; image_digest: string; config: EnvironmentConfig;
  }>(`SELECT e.id,e.name,e.deleted_at,v.version,v.image_digest,v.config
      FROM environments e JOIN environment_versions v ON v.environment_id=e.id
      WHERE e.org_id=$1 AND v.config->'function_runtime' IS NOT NULL ORDER BY e.id, v.version DESC`, [org])]);
  const custom = versions.rows.flatMap(({ id, name, deleted_at, version, image_digest, config }) => {
    const runtime = config.function_runtime;
    if (!validRuntime(runtime) || !image_digest || !pinnedImage.test(image_digest)) return [];
    const pin = { environment_id: id, environment_version: version, profile: runtime.profile, release: runtime.release,
      image_digest: image_digest.slice(image_digest.lastIndexOf('@') + 1) };
    const entry: Installed = { name, pin, image: image_digest, runtime, timeout_s: config.timeout_s,
      vcpu: config.size === 'small' ? 0.5 : 1, egress: config.egress?.flatMap(({ host, label }) => label === 'destructive' ? [] : [{ host, label }]) ?? null,
      status: deleted_at || !approvedImage(image_digest, allowed) ? 'retired' : 'available' };
    return [entry];
  });
  return [...builtins, ...custom];
}

export function functionEnvironmentRoutes(db: pg.Pool, org: string,
  verifier: Pick<CapabilityVerifier, 'verifyCapability'>): Route[] {
  return [{
    method: 'POST', path: '/internal/functions/catalog', callers: ['sandbox-ctl'],
    async handle() { return { body: await functionCatalog(db, org) }; },
  }, {
    method: 'POST', path: '/internal/functions/environment', callers: ['sandbox-ctl'],
    async handle({ body }) {
      const capability = (body as { capability?: unknown } | undefined)?.capability;
      if (typeof capability !== 'string') throw new HttpError(401, 'capability.invalid', 'function capability required');
      const { function: fn } = await verifier.verifyCapability(capability);
      if (!fn) throw new HttpError(403, 'capability.invalid', 'function capability required');
      const entry = (await functionCatalog(db, org)).find(({ pin }) => sameEnvironment(pin, fn.execution.environment));
      // Name is resolved during review. Admission fences the stable Environment ID and version.
      if (!entry || entry.status === 'retired') {
        throw new HttpError(403, 'sandbox.function_environment_retired', 'pinned function Environment is retired');
      }
      const { image, runtime, timeout_s, egress, vcpu } = entry;
      return { body: { image, runtime, timeout_s, egress, vcpu } };
    },
  }];
}
