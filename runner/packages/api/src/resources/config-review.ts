import { runReview } from '@runbook/runner-shared/config-review';
import { resolver, requiresReview, resolvedPlan } from './config-resolve.ts';
import type { SkillDirectory } from './agent-routes.ts';
import type pg from 'pg';
import type { Config } from '@runbook/runner-shared/config';
import type { PublicRequest } from '../server.ts';
import { plan, state, targetOf, type Target } from './config-plan.ts';

export function configRequest(pool: pg.Pool, config: Config, req: PublicRequest, directory?: SkillDirectory) {
  return runReview<Target>(pool, req, {
    targetOf,
    state,
    prepare(request, t, id, intent) {
      const resolve = resolver(pool, config, directory, request, t, id);
      if (requiresReview(t, intent))
        return {
          resolve: (db) => resolve(db, 'resolve'),
          plan: (db, row, preflight) => resolvedPlan(db, request.claims.org_id, t, row, intent, resolve, preflight!),
        };
      return { plan: (db, row) => plan(db, config, request.claims.org_id, t, row, intent) };
    },
  });
}
