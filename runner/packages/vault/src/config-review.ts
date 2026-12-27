import type pg from 'pg';
import { isDeepStrictEqual } from 'node:util';
import { runReview, fail, object, type ReviewTarget } from '@runbook/runner-shared/config-review';
import { semantic } from '@runbook/runner-shared/config-state';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { findSecretShapedValues } from '@runbook/runner-shared/secret-shape';
import { parseRequestPolicy } from '@runbook/runner-shared/request-policy';
import { credentialInput, credentialConfiguration, credentialProjects, writeMetadata } from './credential-metadata.ts';

export function credentialTarget(method: string, path: string): ReviewTarget | undefined {
  const m = /^\/runner\/v1\/credentials\/([\w.:-]+)$/.exec(path);
  if (m && (method === 'PATCH' || method === 'GET')) return { kind: 'credentials', id: m[1]!, project: '' };
}
export async function credentialState(db: pg.Pool | pg.PoolClient, org: string, id: string, lock: boolean) {
  if (lock) await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,7419006))', [id]);
  return (
    await db.query<Record<string, unknown>>(
      `SELECT ${semantic('credentials')} FROM credentials WHERE org_id=$1 AND id=$2 AND scope='org' AND deleted_at IS NULL AND status<>'revoked' ${lock ? 'FOR UPDATE' : ''}`,
      [org, id],
    )
  ).rows[0];
}

export function policySubset(previous: unknown, next: unknown) {
  if (!previous || !next) return false;
  const old = parseRequestPolicy(previous),
    now = parseRequestPolicy(next);
  return (
    old.version === now.version &&
    old.max_requests >= now.max_requests &&
    (old.max_requests_per_minute ?? Infinity) >= (now.max_requests_per_minute ?? Infinity) &&
    now.routes.every(({ ceilings, ...route }) => {
      const found = old.routes.find((r) => r.id === route.id);
      if (!found) return false;
      const { ceilings: limits, ...prior } = found;
      return (
        isDeepStrictEqual(prior, route) &&
        Object.entries(limits ?? {}).every(
          ([key, value]) => ceilings?.[key] !== undefined && BigInt(ceilings[key]) <= BigInt(value),
        )
      );
    })
  );
}
export function credentialReview(pool: pg.Pool, claims: UserAssertionClaims, target: string, body: unknown) {
  return runReview(
    pool,
    { method: 'POST', claims, target, body },
    {
      targetOf: credentialTarget,
      state: (db, t, lock) => credentialState(db, claims.org_id, t.id, lock),
      prepare(_request, t, _id, input) {
        return {
          async plan(db, row) {
            if (row.storage !== 'runbook' || row.type === 'mcp-oauth' || row.type === 'google-identity')
              fail(403, 'auth.browser_session_required');
            const intent = credentialInput(input);
            const fields = Object.keys(intent);
            if (
              !fields.length ||
              fields.some((f) => !['name', 'groups', 'sharing', 'label', 'config', 'request_policy','type','storage'].includes(f))
            )
              fail();
            if(('type' in intent && intent.type!==row.type)||('storage' in intent && intent.storage!==row.storage))fail();
            const current = object(row.config);
            const changes = { ...intent };
            if ('request_policy' in intent) {
              changes.config = { ...current, request_policy: intent.request_policy };
              delete changes.request_policy;
            }
            const configured = credentialConfiguration(
              String(row.type),
              changes.config ?? current,
              changes.groups ?? row.groups,
              current,
            );
            const projects = credentialProjects(changes.sharing ?? row.sharing);
            const old = credentialProjects(row.sharing);
            const label = changes.label ?? row.label;
            if (
              !['read', 'write', 'destructive'].includes(String(label)) ||
              (configured.binding.request_policy &&
                parseRequestPolicy(configured.binding.request_policy).routes.some(
                  (r) =>
                    r.effect !== 'read' &&
                    (label === 'read' || (r.effect === 'destructive' && label !== 'destructive')),
                ))
            )
              fail();
            const narrow =
              fields.length === 1 &&
              ((fields[0] === 'sharing' &&
                Array.isArray(old) &&
                Array.isArray(projects) &&
                projects.length < old.length &&
                projects.every((p) => old.includes(p))) ||
                (fields[0] === 'request_policy' && policySubset(current.request_policy, intent.request_policy)));
            const classification =
              fields.includes('name') || current.secret_source || configured.binding.secret_source
                ? ('proposal_only' as const)
                : narrow
                  ? ('narrowing' as const)
                  : ('widening' as const);
            const prior = Object.fromEntries(Object.keys(changes).map((k) => [k, row[k]]));
            if (findSecretShapedValues([prior, changes, row.name]).length) fail(403, 'auth.browser_session_required');
            return {
              classification,
              dependencies: {},
              prior,
              change: { ...changes, target_name: changes.name ?? row.name },
              diff: { fields, reasons: [classification] },
              apply: async () => {
                const saved = await writeMetadata(db, claims, changes, t.id, undefined, undefined, true);
                return { id: saved.id, status: saved.status, label: saved.label, sharing: saved.sharing };
              },
            };
          },
        };
      },
    },
  );
}
