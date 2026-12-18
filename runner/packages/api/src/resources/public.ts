import { isDeepStrictEqual } from 'node:util';
import type pg from 'pg';
import type { Config } from '@runbook/runner-shared/config';
import { matchPublicRoute, PROPOSAL_REQUEST } from '@runbook/runner-shared/contracts/public';
import { HttpError } from '@runbook/runner-shared/http';
import { authorize } from '../authorize.ts';
import type { PublicRequest } from '../server.ts';
import { agentResources, type SkillDirectory } from './agent-routes.ts';
import { setupProgress } from './setup-progress.ts';
import { agentActivity } from './activity.ts';
import { credentialResources } from './credentials.ts';
import { catalogPresets, catalogResources, isCatalog } from './catalog.ts';
import { projectToolConnections } from './catalog-tools.ts';
import { createProposal, proposalResources } from './proposals.ts';
import { agentAudit, exportAudit } from './audit.ts';
import { transcriptPage } from './transcripts.ts';
import { fetchWithTrace } from '@runbook/runner-shared/telemetry';
import type { ArchiveReader } from '../retention/read.ts';
import { budgetsOverview } from '../ledger/overview.ts';
import { environmentResources } from './environments.ts';
import { anthropicVaultResources } from './anthropic-vaults.ts';
import { readUsage, usageWindow } from './usage.ts';

function denied(): never {
  throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
}

export function publicResources(pool: pg.Pool, config: Config, sync: () => Promise<void>, directory?: SkillDirectory, archives?: ArchiveReader) {
  const agents = agentResources(pool, sync, directory, archives);
  const environments = environmentResources(pool);
  const catalog = catalogResources(pool, config, sync);
  const credentials = credentialResources(pool, config, sync);
  const anthropicVaults = anthropicVaultResources(pool, config, sync);
  const proposals = proposalResources(pool, async (request, proposal, client) => {
    const method = proposal.target_id ? 'PATCH' : 'POST';
    if (proposal.kind === 'agent.change') {
      const { project_id, method: storedMethod, ...body } = proposal.diff;
      const next = storedMethod === 'DELETE' || storedMethod === 'POST' ? storedMethod : method;
      return agents({ ...request, method: next, body }, String(project_id), proposal.target_id ?? undefined,
        storedMethod === 'POST' ? 'pause' : undefined, client);
    }
    if (proposal.kind === 'catalog.change') {
      const { resource, change, method: storedMethod, operation } = proposal.diff;
      if (resource === 'anthropic-vaults') return anthropicVaults.apply(request, proposal.id);
      if (resource === 'environments' || resource === 'environment-registries') {
        if (typeof storedMethod !== 'string' || !['POST', 'PATCH', 'DELETE', 'PUT'].includes(storedMethod)) {
          throw new HttpError(422, 'proposal.invalid', 'invalid proposal');
        }
        return environments({ ...request, method: storedMethod, body: change }, resource,
          proposal.target_id ?? undefined, operation === 'resolve-digest' ? operation : undefined, client);
      }
      if (typeof resource !== 'string' || !isCatalog(resource)) throw new HttpError(422, 'proposal.invalid', 'invalid proposal');
      return catalog({ ...request, method: resource === 'policy' ? 'PUT' : method, body: change },
        resource, proposal.target_id ?? undefined, undefined, client);
    }
    if (proposal.kind === 'credential.change' && proposal.diff.operation === 'revoke') {
      return credentials.applyRevocation(request, proposal.id);
    }
    if (proposal.kind === 'group.projects') {
      const approval = request.claims.group_projects_approval;
      if (!directory || !request.assertion || !approval || approval.group !== proposal.target_id ||
          !isDeepStrictEqual(approval.change, proposal.diff)) denied();
      const { coreUrl, installId, token } = directory;
      const response = await fetchWithTrace(
        `${coreUrl}/v1/runner-installs/${installId}/group-project-proposals/${proposal.id}/apply`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ assertion: request.assertion.token }),
          redirect: 'error', signal: AbortSignal.timeout(10_000),
        },
      );
      if (!response.ok) {
        throw new HttpError(response.status, 'proposal.group_projects_failed', 'Runbook could not update the group project access');
      }
      return;
    }
    throw new HttpError(422, 'proposal.invalid', 'invalid proposal');
  }, sync);

  async function propose(request: PublicRequest) {
    const { claims } = request;
    if (claims.principal !== 'agent' || !claims.scopes.includes('runner:admin')) denied();
    const { method, path, body } = (request.body ?? {}) as Record<string, unknown>;
    if (typeof method !== 'string' || typeof path !== 'string' || !/^\/runner\/v1(?:\/[A-Za-z0-9_.:-]+)+$/.test(path)) {
      throw new HttpError(422, 'proposal.invalid', 'invalid proposal request');
    }
    const segments = path.split('/');
    const resource = segments[3];
    if (method === 'PUT' && resource === 'groups' && segments[5] === 'projects' && segments.length === 6) {
      if (authorize(claims, 'widen', { kind: 'org' }) !== 'proposal') denied();
      const change = (body ?? {}) as Record<string, unknown>;
      if (Object.keys(change).some((key) => key !== 'all' && key !== 'project_ids') ||
          (change.all === true ? change.project_ids !== undefined :
            (change.all !== false && change.all !== undefined) || !Array.isArray(change.project_ids) ||
            change.project_ids.some((project: unknown) => typeof project !== 'string'))) {
        throw new HttpError(422, 'proposal.invalid', 'invalid group projects');
      }
      return { status: 202, body: await createProposal(pool, claims, {
        kind: 'group.projects', targetType: 'groups', targetId: segments[4]!, diff: change,
      }) };
    }
    if (!matchPublicRoute(method, path)?.mfa_proposal) denied();
    const change = { method, target: path, body, claims, proposeOnly: true } as const;
    if (isCatalog(resource)) return catalog(change, resource, segments[4], segments[5]);
    if (resource === 'credentials') return credentials(change, segments);
    if (resource === 'environments' || resource === 'environment-registries') return environments(change, resource, segments[4], segments[5]);
    if (resource === 'anthropic') return anthropicVaults.propose(change, segments);
    if (resource === 'projects' && segments[5] === 'agents') return agents(change, segments[4] ?? '', segments[6], segments[7]);
    denied();
  }
  return async (request: PublicRequest): Promise<{ status?: number; body?: unknown }> => {
    const { method, target, claims } = request;
    if (method === 'POST' && target === PROPOSAL_REQUEST) return propose(request);
    const url = new URL(target, 'http://internal');
    const route = matchPublicRoute(method, url.pathname);
    if (!route) throw new HttpError(404, 'route.not_found', 'no such route');
    if (!claims.scopes.includes(route.scope)) denied();
    if (method === 'GET' && url.pathname === '/runner/v1/presets') return { body: { items: config.connectionPresets ?? [] } };
    if (method === 'GET' && url.pathname === '/runner/v1/budgets') return { body: await budgetsOverview(pool, claims) };
    if (method === 'GET' && url.pathname === '/runner/v1/setup-progress') {
      return { body: await setupProgress(pool, claims, url.searchParams) };
    }
    if (method === 'GET' && url.pathname === '/runner/v1/usage') {
      const admin = claims.org_role === 'owner' || claims.org_role === 'admin';
      const window = usageWindow(url.searchParams.get('level') ?? 'project', url.searchParams.get('period') ?? 'day',
        url.searchParams.get('date') ?? new Date().toISOString().slice(0, 10));
      const projects = admin ? null : Object.keys(claims.project_roles);
      return { body: { items: await readUsage(pool, window, projects, url.searchParams.get('group_id')) } };
    }
    if (method === 'GET' && url.pathname === '/runner/v1/audit') {
      if (claims.org_role !== 'owner' && claims.org_role !== 'admin') denied();
      const cursor = url.searchParams.get('after') ?? '0';
      if (!/^\d{1,18}$/.test(cursor)) throw new HttpError(400, 'audit.invalid_cursor', 'invalid audit cursor');
      return { body: await exportAudit(pool, cursor) };
    }
    const segments = url.pathname.split('/');
    const resource = segments[3];
    if (method === 'GET' && !segments[4] && url.searchParams.get('presets') === 'true' &&
        (resource === 'credentials' || resource === 'mcp-servers')) return catalogPresets(resource, claims);
    if (resource === 'environments' || resource === 'environment-registries') {
      return environments(request, resource, segments[4], segments[5]);
    }
    if (method === 'GET' && resource === 'projects' && segments[5] === 'mcp-tools') {
      return { body: await projectToolConnections(pool, claims, segments[4] ?? '') };
    }
    if (isCatalog(resource)) return catalog(request, resource, segments[4], segments[5]);
    if (resource === 'proposals') {
      const id = segments[4];
      if (id && method === 'POST' && segments[5] === 'approve') {
        const { rows: [proposal] } = await pool.query<{ kind: string; operation: string | null }>(
          "SELECT kind, diff->>'operation' AS operation FROM proposals WHERE id = $1", [id]);
        if (proposal?.kind === 'credential.change' && proposal.operation !== 'revoke') return credentials.approve(request, id);
      }
      return proposals(request, id, segments[5]);
    }
    if (method === 'POST' && resource === 'oauth' && segments[4] === 'callback' && segments[5]) {
      return credentials.oauth(request, segments[5], 'callback');
    }
    if (method === 'POST' && resource === 'credentials' && segments[4] && segments[5] &&
        ['oauth-discover', 'oauth-confirm', 'connect', 'disconnect'].includes(segments[5])) {
      return credentials.oauth(request, segments[4], segments[5]);
    }
    if (segments[3] === 'credentials' || segments[3] === 'ingest-key') return credentials(request, segments);
    if (method === 'GET' && route.path === '/runner/v1/transcripts/{step_run_id}') {
      const cursor = Number(url.searchParams.get('after') ?? '0');
      if (!Number.isSafeInteger(cursor) || cursor < 0) throw new HttpError(400, 'transcript.invalid_cursor', 'invalid transcript cursor');
      return { body: await transcriptPage(pool, claims, segments[4] ?? '', cursor, url.searchParams.get('claim_id') ?? undefined, archives) };
    }
    if (method === 'GET' && route.path === '/runner/v1/projects/{project_id}/agents/{agent_id}/audit') {
      const projectId = segments[4] ?? '';
      if (!Object.hasOwn(claims.project_roles, projectId) || claims.project_roles[projectId] !== 'admin') denied();
      const cursor = url.searchParams.get('after') ?? '0';
      if (!/^\d{1,18}$/.test(cursor)) throw new HttpError(400, 'audit.invalid_cursor', 'invalid audit cursor');
      return { body: await agentAudit(pool, projectId, segments[6] ?? '', cursor) };
    }
    if (method === 'GET' && route.path === '/runner/v1/projects/{project_id}/agents/{agent_id}/activity') {
      const projectId = segments[4] ?? '';
      if (authorize(claims, 'read', { kind: 'agent', projectId }) !== 'allow') denied();
      const now = Date.now();
      return { body: await agentActivity(pool, projectId, segments[6] ?? '', new Date(now - 86_400_000), new Date(now)) };
    }
    if (resource === 'anthropic' && segments[4] === 'vaults') return anthropicVaults.vaults(request, url, segments);
    if (segments[3] === 'projects' && segments[5] === 'agents') {
      return agents(request, segments[4] ?? '', segments[6], segments[7]);
    }
    throw new HttpError(501, 'route.unavailable', 'runner route unavailable');
  };
}
