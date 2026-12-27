import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTransaction } from './db.ts';
import { canonicalJson } from './binding.ts';
import { findSecretShapedValues } from './secret-shape.ts';
import type { UserAssertionClaims } from './contracts/core.ts';
import { HttpError } from './http.ts';

type Fields = Record<string, unknown>;
export type ReviewTarget = { kind: string; project: string; id: string; action?: string };
type Request = { claims: UserAssertionClaims; method: string; target: string; body: unknown };
type Candidate = {
  prior: Fields;
  change: Fields;
  dependencies: Fields;
  classification: 'narrowing' | 'widening' | 'proposal_only';
  diff: { fields: string[]; reasons: string[] };
  apply: () => Promise<unknown>;
};
interface Adapter<T extends ReviewTarget> {
  targetOf(method: string, path: string): T | undefined;
  state(db: pg.PoolClient, t: T, lock: boolean): Promise<Fields | undefined>;
  prepare(
    req: Request,
    t: T,
    id: string,
    intent: Fields,
  ): {
    resolve?: (db: pg.PoolClient) => Promise<Fields>;
    plan: (db: pg.PoolClient, row: Fields, preflight?: Fields) => Promise<Candidate>;
  };
}
export const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
export function fail(status = 422, code = 'runner.invalid_request'): never {
  const advice: Record<string, string> = {
    'runner.invalid_request': 'Check the submitted fields and values against the runner schema.',
    'auth.browser_session_required': 'Ask a person to make this change in Runner settings.',
    'auth.denied': 'Check your runner scope and permissions on this resource.',
    'runner.resource_changed': 'Reload the resource and review the change again.',
    'runner.name_conflict': 'Choose a different name or ID.',
    'runner.proposal_stale': 'Reload the proposal and submit a new change if necessary.',
    'runner.idempotency_conflict': 'Use a new operation key for a different request.',
    'runner.replay_expired': 'Check the current state before starting another operation.',
    'runner.precondition_required': 'Read this resource and send its ETag in If-Match.',
    'runner.proposal_limit': 'Withdraw or resolve an open proposal before filing another.',
    'proposal.closed': 'Read the proposal for its final decision.',
    'resource.not_found': 'Check the resource ID and project.',
    'catalog.invalid_snapshot': 'Select an existing snapshot from this server and source.',
  };
  throw new HttpError(status, code, advice[code] ?? 'Check the requested operation and reload the resource.');
}
export function checkInput(value: unknown) {
  const finding = findSecretShapedValues(value)[0];
  if (!finding) return;
  const path =
    /^[a-zA-Z0-9_.[\]-]{1,100}$/.test(finding.path) && !findSecretShapedValues(finding.path).length
      ? finding.path
      : 'input';
  throw new HttpError(
    422,
    'runner.invalid_request',
    `Remove secret material from ${path}. Reference an existing credential by ID.`,
  );
}
export function object(input: unknown): Fields {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail();
  return input as Fields;
}

export function etag(scope: string[], t: ReviewTarget, row: Fields) {
  return '"' + digest([scope, t.project, t.kind, t.id, row]) + '"';
}

const prefix = '/runner/v1/config-review/v1/';
type Roles = Pick<UserAssertionClaims, 'org_role' | 'project_roles'>;
function role(actor: Roles, target: ReviewTarget) {
  if (!target.project) return ['owner', 'admin'].includes(actor.org_role) ? 'admin' : undefined;
  const role = actor.project_roles?.[target.project];
  return role === 'admin' || (role === 'editor' && target.action !== 'pause') ? role : undefined;
}
function denied(): never {
  return fail(403, 'auth.denied');
}
type Result = { status: number; body?: unknown; etag?: string };
const stale = {
  status: 409,
  body: {
    error: {
      code: 'runner.proposal_stale',
      message: 'The reviewed change is stale. Reload and submit a new proposal.',
    },
  },
};

export async function runReview<T extends ReviewTarget>(
  pool: pg.Pool,
  req: Request,
  { targetOf, state, prepare }: Adapter<T>,
) {
  const c = req.claims;
  const x = c.config_review;
  if (
    !x ||
    x.protocol !== 'config_review_v1' ||
    req.method !== 'POST' ||
    !c.scopes.includes('runner:admin') ||
    !x.credential_id ||
    !x.idempotency_key ||
    x.idempotency_key.length > 128 ||
    !Number.isSafeInteger(x.policy_revision) ||
    !['auto', 'propose', 'non_widening'].includes(x.agent_config)
  )
    denied();
  const scope = [c.org_id, c.aud.slice('runner:'.length)];
  const withdraw = x.method === 'PATCH' && /^\/runner\/v1\/proposals\/(cfg_[a-f0-9-]+)$/.exec(x.target);
  const decision =
    withdraw || (x.method === 'POST' && /^\/runner\/v1\/proposals\/(cfg_[a-f0-9-]+)\/(approve|reject)$/.exec(x.target));
  const approving = decision && decision[2] === 'approve';
  const id = decision ? decision[1]! : 'cfg_' + randomUUID();
  const resource = targetOf(x.method, x.target);
  if (decision) {
    if (
      (!withdraw && c.principal !== 'human') ||
      !x.review_digest ||
      (approving && (x.interaction !== 'browser' || !c.session_hash || (!c.fresh_mfa && !x.mfa_exempt)))
    )
      denied();
  } else if (
    c.principal !== 'agent' ||
    !['oauth', 'pat'].includes(x.interaction) ||
    !resource ||
    x.method === 'GET' ||
    !role(c, resource)
  )
    denied();
  const canDecide = (target: ReviewTarget, d: { credential_id: string; sponsor_id: string }) =>
    withdraw
      ? (c.principal === 'agent' && x.credential_id === d.credential_id) ||
        (c.principal === 'human' && x.interaction === 'browser' && !!c.session_hash && c.user_id === d.sponsor_id)
      : role(c, target) === 'admin' && d.credential_id !== x.credential_id;
  if (req.target === prefix + 'prepare') {
    let credential_id;
    if (decision) {
      const {
        rows: [d],
      } = await pool.query(
        `SELECT credential_id,method,target,sponsor_id FROM config_proposal_details
        WHERE org_id=$1 AND install_id=$2 AND proposal_id=$3 AND review_digest=$4`,
        [...scope, id, x.review_digest],
      );
      if (!d) fail(409, 'runner.proposal_stale');
      const target = targetOf(d.method, d.target);
      if (!target || !canDecide(target, d)) denied();
      credential_id = d.credential_id;
    }
    return { status: 200, body: { protocol: x.protocol, challenge: c.jti, credential_id } };
  }
  if (req.target !== prefix + 'apply') denied();
  const payload = object(req.body);
  const change = payload.change;
  const key = [...scope, x.credential_id, x.idempotency_key];
  const requestHash = digest([c.user_id, x.method, x.target, x.if_match ?? null, change]);
  let target = resource;
  let detail:
    | {
        review_digest: string;
        method: string;
        target: string;
        credential_id: string;
        sponsor_id: string;
        proposer_id: string;
        classifier_version: number;
        policy_revision: string;
        expires_at: Date;
        intent: unknown;
        base_etag: string;
        classification: string;
        before_state: unknown;
        after_state: unknown;
        dependencies: unknown;
        project_ids: string[];
        reasons: unknown;
      }
    | undefined;
  if (decision) {
    if (
      object(change).review_digest !== x.review_digest ||
      Object.keys(object(change)).length !== (withdraw ? 2 : 1) ||
      (withdraw && object(change).action !== 'withdraw')
    )
      fail();
    detail = (
      await pool.query('SELECT * FROM config_proposal_details WHERE org_id=$1 AND install_id=$2 AND proposal_id=$3', [
        ...scope,
        id,
      ])
    ).rows[0];
    if (!detail || detail.review_digest !== x.review_digest) fail(409, 'runner.proposal_stale');
    target = targetOf(detail.method, detail.target);
    if (!target || !canDecide(target, detail)) denied();
  }
  if (!target) denied();
  const t = target;

  const intent = object(detail?.intent ?? change ?? {});
  checkInput(intent);
  if (t.action === 'create') t.id = t.kind === 'groups' ? String(intent.group_id ?? '') : id.slice(4);
  const match = 'org_id=$1 AND install_id=$2 AND credential_id=$3 AND operation_key=$4';
  const replay = (saved: pg.QueryResultRow) => {
    if (saved.request_hash !== requestHash) fail(409, 'runner.idempotency_conflict');
    if (!saved.response_body) fail(409, 'runner.replay_expired');
    return saved.response_body as Result;
  };
  const saved = (await pool.query('SELECT request_hash,response_body FROM config_receipts WHERE ' + match, key))
    .rows[0];
  if (saved) return replay(saved);
  if (!decision && t.action !== 'create' && !x.if_match) fail(428, 'runner.precondition_required');
  const prepared = prepare(
    { claims: c, body: intent, method: detail?.method ?? x.method, target: detail?.target ?? x.target },
    t,
    id,
    intent,
  );
  let preflight: Record<string, unknown> | undefined;
  let moved: string | undefined;
  if (prepared.resolve && (!decision || approving)) {
    const client = await pool.connect();
    try {
      preflight = await prepared.resolve(client);
    } catch (err) {
      if (!decision || !(err instanceof HttpError) || err.status >= 500) throw err;
      moved = err.code;
    } finally {
      client.release();
    }
  }
  const conflict = {
    status: 409,
    body: { error: { code: 'runner.name_conflict', message: 'The name or ID is already in use.' } },
  };
  const changed = (reason: string) => ({ ...stale, body: { error: { ...stale.body.error, reason } } });
  return withTransaction(pool, async (db) => {
    const inserted = await db.query(
      `INSERT INTO config_receipts(org_id,install_id,credential_id,operation_key,request_hash)
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
      [...key, requestHash],
    );
    if (!inserted.rowCount)
      return replay(
        (await db.query('SELECT request_hash,response_body FROM config_receipts WHERE ' + match, key)).rows[0],
      );
    const finish = async (result: Result) => {
      await db.query(
        'UPDATE config_receipts SET response_status=$5,response_body=$6,response_etag=$7,completed_at=now() WHERE ' +
          match,
        [...key, result.status, JSON.stringify(result), result.etag ?? null],
      );
      return result;
    };
    const audit = async (event: string, classification: string, proposal?: string) => {
      await db.query(
        `INSERT INTO audit_log(id,actor,action,resource_type,resource_id,detail) VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          randomUUID(),
          { kind: c.principal, id: c.user_id },
          'runner.config_' + event,
          t.kind,
          t.id,
          {
            classification,
            proposal,
            policy_revision: x.policy_revision,
            install_id: scope[1],
            project_id: t.project,
            sponsor_id: detail?.sponsor_id ?? c.sponsor_id,
          },
        ],
      );
    };
    const close = async (outcome: string, result: Result) => {
      await db.query(
        `INSERT INTO config_decisions(proposal_id,reviewer_id,operation_key,review_digest,outcome,decided_at)
        VALUES ($1,$2,$3,$4,$5,now())`,
        [id, c.user_id, x.idempotency_key, x.review_digest, outcome],
      );
      if (outcome === 'stale') {
        const error = (result.body as { error: { reason?: string; code: string } }).error;
        await db.query('UPDATE proposals SET reason=$2 WHERE id=$1', [id, error.reason ?? error.code]);
      }
      await db.query('UPDATE proposals SET status=$2,decided_by=$3,decided_at=now() WHERE id=$1', [
        id,
        outcome === 'stale' ? 'rejected' : outcome,
        c.user_id,
      ]);
      await audit(withdraw && outcome === 'rejected' ? 'withdrawn' : outcome, detail!.classification, id);
      return finish(result);
    };
    let reviewed;
    if (detail) {
      const p = (
        await db.query(
          `SELECT *,expires_at<=clock_timestamp() AS expired FROM proposals WHERE id=$1 AND kind='config.v1' FOR UPDATE`,
          [id],
        )
      ).rows[0];
      if (!p || p.status !== 'open') fail(409, 'proposal.closed');
      if (p.expired)
        return close('expired', {
          status: 410,
          body: { error: { code: 'proposal.expired', message: 'Submit a new proposal for review.' } },
        });
      if (withdraw) {
        await db.query('INSERT INTO config_withdrawals(proposal_id,actor_id) VALUES ($1,$2)', [id, c.user_id]);
        return close('rejected', { status: 204 });
      }
      if (!approving) return close('rejected', { status: 204 });
      if (moved) return close('stale', changed(moved));
      reviewed = p;
      const original = payload.submitter as (Roles & { user_id: string; credential_id: string }) | null;
      if (
        !original ||
        original.user_id !== detail.proposer_id ||
        original.credential_id !== detail.credential_id ||
        !role(original, t) ||
        detail.classifier_version !== 1 ||
        Number(detail.policy_revision) !== x.policy_revision ||
        p.expires_at.getTime() !== detail.expires_at.getTime()
      )
        return close(
          'stale',
          changed(
            detail.classifier_version !== 1
              ? 'classifier_changed'
              : Number(detail.policy_revision) !== x.policy_revision
                ? 'policy_changed'
                : p.expires_at.getTime() !== detail.expires_at.getTime()
                  ? 'expiry_changed'
                  : 'proposer_permissions_changed',
          ),
        );
    }
    const row = await state(db, t, true);
    if (!row) return decision ? close('stale', changed('target_removed')) : fail(404, 'resource.not_found');
    const base = etag(scope, t, row);
    if (detail && detail.base_etag !== base) return close('stale', changed(t.kind));
    if (!decision && x.if_match && x.if_match !== base) fail(412, 'runner.resource_changed');
    let candidate;
    try {
      candidate = await prepared.plan(db, row, preflight);
    } catch (error) {
      if (decision && error instanceof HttpError && error.status < 500)
        return close('stale', error.code === 'runner.name_conflict' ? conflict : changed(error.code));
      throw error;
    }
    const { classification, dependencies, prior } = candidate;
    const diff = {
      fields: candidate.diff.fields,
      classification,
      reasons: candidate.diff.reasons,
      policy_revision: x.policy_revision,
      resource: t.kind,
      operation: t.action ?? 'edit',
    };
    if (detail) {
      const priorDeps = object(detail.dependencies);
      for (const [name, value] of Object.entries(dependencies))
        if (priorDeps[name] !== value) return close('stale', changed(name));
      if (digest(detail.after_state) !== digest(candidate.change)) {
        const before = object(detail.after_state);
        const affected = Object.keys(candidate.change).filter(
          (k) => digest(before[k] ?? null) !== digest(candidate.change[k] ?? null),
        );
        if (affected.includes('config') && before.config && candidate.change.config) {
          const oldConfig = object(before.config),
            nextConfig = object(candidate.change.config);
          const keys = Object.keys(nextConfig).filter(
            (k) => digest(oldConfig[k] ?? null) !== digest(nextConfig[k] ?? null),
          );
          if (keys.length) return close('stale', changed(keys.join(', ')));
        }
        return close('stale', changed(affected.join(', ') || t.kind));
      }
    }
    const sponsor = detail?.sponsor_id ?? c.sponsor_id ?? c.user_id;
    const expires = detail ? detail.expires_at : new Date(Date.now() + 7 * 86400000);
    const hash = digest([
      1,
      scope,
      id,
      detail ? detail.method : x.method,
      detail ? detail.target : x.target,
      detail?.proposer_id ?? c.user_id,
      detail?.credential_id ?? x.credential_id,
      x.policy_revision,
      sponsor,
      base,
      intent,
      prior,
      candidate.change,
      diff,
      dependencies,
      expires.toISOString(),
    ]);
    if (
      detail &&
      (hash !== x.review_digest ||
        digest(reviewed.diff) !== digest({ ...diff, review_digest: hash }) ||
        reviewed.proposed_by !== detail.proposer_id ||
        reviewed.sponsor_id !== sponsor ||
        reviewed.target_type !== t.kind ||
        reviewed.target_id !== t.id ||
        reviewed.project_id !== (t.project || null) ||
        digest(detail.project_ids) !== digest(t.project ? [t.project] : []) ||
        detail.classification !== classification ||
        digest(detail.dependencies) !== digest(dependencies) ||
        digest(detail.reasons) !== digest(diff.reasons) ||
        digest(detail.before_state) !== digest(prior) ||
        digest(detail.after_state) !== digest(candidate.change))
    )
      return close('stale', changed('review_changed'));
    if (
      !decision &&
      (role(c, t) !== 'admin' ||
        x.agent_config === 'propose' ||
        classification === 'proposal_only' ||
        (classification === 'widening' && x.agent_config !== 'auto'))
    ) {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,7419022))', [x.credential_id]);
      const open = await db.query(
        `SELECT 1 FROM config_proposal_details d JOIN proposals p ON p.id=d.proposal_id
        WHERE d.org_id=$1 AND d.install_id=$2 AND d.credential_id=$3 AND p.status='open' AND p.expires_at>now() LIMIT 10`,
        [...scope, x.credential_id],
      );
      if (open.rows.length >= 10) fail(429, 'runner.proposal_limit');
      await db.query(
        `INSERT INTO proposals(id,kind,target_type,target_id,project_id,diff,proposed_by,sponsor_id,expires_at)
        VALUES ($1,'config.v1',$2,$3,$4,$5,$6,$7,$8)`,
        [id, t.kind, t.id, t.project || null, { ...diff, review_digest: hash }, c.user_id, sponsor, expires],
      );
      await db.query(
        `INSERT INTO config_proposal_details(proposal_id,org_id,install_id,project_ids,credential_id,
        proposer_id,sponsor_id,method,target,intent,before_state,after_state,dependencies,base_etag,classifier_version,
        classification,reasons,policy_revision,expires_at,review_digest)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,1,$15,$16,$17,$18,$19)`,
        [
          id,
          ...scope,
          t.project ? [t.project] : [],
          x.credential_id,
          c.user_id,
          c.sponsor_id ?? c.user_id,
          x.method,
          x.target,
          intent,
          prior,
          candidate.change,
          dependencies,
          base,
          classification,
          JSON.stringify(diff.reasons),
          x.policy_revision,
          expires,
          hash,
        ],
      );
      await audit('proposed', classification, id);
      const group = t.project ? encodeURIComponent(String(row.group_id ?? candidate.change.group_id)) + '/' : '';
      return finish({
        status: 202,
        body: {
          id,
          review_digest: hash,
          status: 'open',
          expires_at: expires.toISOString(),
          classification,
          reasons: diff.reasons,
          review_url: new URL('/runner/' + group + 'proposals#' + id, c.iss).href,
        },
      });
    }
    if (detail && (await db.query('SELECT clock_timestamp()>=$1 AS expired', [detail.expires_at])).rows[0].expired)
      return close('expired', { status: 410, body: { error: { code: 'proposal.expired' } } });
    let body;
    await db.query('SAVEPOINT reviewed_write');
    try {
      body = await candidate.apply();
    } catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT reviewed_write');
      if (decision && ['23505', 'catalog.conflict'].includes(String((error as { code?: string }).code)))
        return close('stale', conflict);
      if (decision && error instanceof HttpError && error.status < 500) return close('stale', changed(error.code));
      throw error;
    }
    const rev = await db.query(
      `INSERT INTO config_generations(org_id,install_id,project_id,resource_type,resource_id,generation)
      VALUES ($1,$2,$3,$4,$5,1) ON CONFLICT (org_id,install_id,project_id,resource_type,resource_id)
      DO UPDATE SET generation=config_generations.generation+1 RETURNING generation`,
      [...scope, t.project, t.kind, t.id],
    );
    await db.query(
      'INSERT INTO config_sync(org_id,install_id,project_id,resource_type,resource_id,generation) VALUES ($1,$2,$3,$4,$5,$6)',
      [...scope, t.project, t.kind, t.id, rev.rows[0].generation],
    );
    await audit('applied', classification, decision ? id : undefined);
    if (decision) return close('approved', { status: 204 });
    const current = await state(db, t, false);
    if (!current) fail(409, 'runner.resource_changed');
    return finish({ status: body ? 200 : 204, body, etag: etag(scope, t, current) });
  });
}

/** Bind the existing, proposal-only transports to exactly the record a browser read. */
export function reviewDigest(p:{id:string;kind:string;target_id:string|null;project_id?:string|null;diff:unknown;expires_at:Date}){
  return digest([p.id,p.kind,p.target_id,p.project_id??null,p.diff,p.expires_at.toISOString()]);
}
