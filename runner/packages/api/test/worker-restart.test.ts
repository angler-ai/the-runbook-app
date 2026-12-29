import { expect, it, vi } from 'vitest';
import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import { HttpError } from '@runbook/runner-shared/http';
import type { Config } from '@runbook/runner-shared/config';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import { workerClients } from '@runbook/runner-shared/agent/clients';
import { sandboxService } from '../../sandbox-ctl/src/server.ts';
import { KubernetesSandboxBackend } from '../../sandbox-ctl/src/kubernetes.ts';
import { startSandbox } from '../../worker/src/sandbox-start.ts';
import { ledgerRoutes } from '../src/ledger/routes.ts';

it.skipIf(!hasTestDatabase)('prevents a second native launch after controller restart between pod creation and response', async () => {
  const db = await createTestDatabase();
  const pool = db.pool('scheduler');
  const claims = { sub: 'step', runner_id: 'r', group_id: 'g', project_id: 'p', agent_id: 'a',
    agent_version: 'v', claim_id: 'claim', generation: 1 } as GrantClaims;
  const verifier = { verifyCapability: async () => claims };
  const id = sandboxIdForClaim(claims);
  const config: Config = { role: 'sandbox-ctl', listen: { host: '', port: 0 }, inboundTokens: {}, outboundTokens: {},
    urls: { api: 'http://api', 'sandbox-ctl': 'http://controller' } };
  const ledger = ledgerRoutes(pool, verifier as never, 'org', () => {});
  const kinds: string[] = [];
  const responses: number[] = [];
  const launch = vi.fn(async () => { throw new TypeError('lost pod response'); });
  const controller = () => {
    const backend = new KubernetesSandboxBackend({ json: launch } as never, 'registry.example/helper@sha256:' + 'a'.repeat(64));
    return sandboxService(backend, config, verifier, () => {}, { kubernetes: true });
  };
  let service = controller();
  const fetcher: typeof fetch = async (url, init) => {
    const { hostname, pathname } = new URL(String(url));
    const api = hostname === 'api';
    const body = JSON.parse(String(init?.body));
    if (pathname.endsWith('/reserve')) kinds.push(body.kind);
    const route = (api ? ledger : service.routes).find(r => r.path === pathname.replace(id, '{id}'))!;
    try {
      const result = await route.handle({ caller: api ? 'sandbox-ctl' : 'worker', body, params: { id },
        request: { method: 'POST', headers: Object.fromEntries(new Headers(init?.headers)) } });
      return result.status === 204 ? new Response(null, { status: 204 }) : Response.json(result.body);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      if (!api) {
        responses.push(error.status);
        if (responses.length === 1) service = controller(); // real empty live and creating maps
      }
      return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status });
    }
  };
  try {
    await db.admin().query(`
      INSERT INTO groups(group_id,name,projects) VALUES ('g','group','["p"]');
      INSERT INTO agents(id,project_id,group_id,name,status,current_version_id) VALUES ('a','p','g','agent','active','v');
      INSERT INTO agent_versions(id,agent_id,version,config,ceiling,created_by)
        VALUES ('v','a',1,'{"limits":{"timeout_s":60}}','{"max_cost_usd":5}','test');
      INSERT INTO slots(id,step_run_id,runner_id,group_id,project_id,agent_id,execution_id,max_cost_usd,claim_id,claim_generation,
          expires_at,agent_version_id) VALUES ('slot','step','r','g','p','a','run',5,'claim',1,now()+interval '10 minutes','v')`);
    vi.stubGlobal('fetch', fetcher);
    await expect(startSandbox(workerClients(config, fetcher), () => 'fixture', id, '/internal/sandboxes',
      { image: 'registry.example/helper@sha256:' + 'a'.repeat(64), size: 'small' }, new AbortController().signal, 5000, [0]))
      .rejects.toMatchObject({ status: 503, code: 'sandbox.unavailable' });
    expect(responses).toEqual([503, 410, 409]);
    expect(kinds).toEqual(['compute', 'compute_retry']);
    expect(launch).toHaveBeenCalledOnce();
    expect((await pool.query("SELECT status FROM ledger_reservations WHERE slot_id='slot'")).rows).toEqual([{ status: 'reserved' }]);
  } finally {
    vi.unstubAllGlobals();
    await db.drop();
  }
});
