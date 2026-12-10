import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { HttpError, type Route } from '@runbook/runner-shared/http';
import type { Config } from '@runbook/runner-shared/config';
import type { MaterialStore } from '../material.ts';
import { sandboxListener } from './listener.ts';

/** The startup listener carries no lease or credentials and has an empty allowlist. */
export function startupProbeRoute(config: Config, store: MaterialStore): Route {
  let running = false;
  return {
    method: 'POST', path: '/internal/isolation-probe', callers: ['sandbox-ctl'],
    async handle({ body }) {
      const host = (body as { host?: unknown } | null)?.host;
      if (running || typeof host !== 'string' || !isIPv4(host) || !isIPv4(config.listen.host)
        || config.listen.host === '0.0.0.0' || host === config.listen.host
        || !Object.values(networkInterfaces()).flat().some((entry) => entry?.address === host && !entry.internal)) {
        throw new HttpError(403, 'egress.denied', 'Isolation probe listener is unavailable');
      }
      running = true;
      const now = Math.floor(Date.now() / 1000);
      try {
        const listener = await sandboxListener({
          claims: {
            iss: config.corePublicUrl ?? config.coreUrl!, aud: 'runner:isolation-probe',
            sub: 'isolation-probe', kind: 'capability', claim_id: 'isolation-probe', generation: 0,
            runner_id: '', group_id: '', agent_id: '', agent_version: '', project_id: '',
            destructive: false, reach: 'read', network: [], connections: [], model_profile: null,
            max_tokens: null, timeout_ms: null, step_deadline_ms: null,
            iat: now, exp: now + 15, jti: '',
          },
          store, layers: [{}, {}, {}], listenHost: host, publicHost: host,
          onClose: () => { running = false; },
        });
        return { status: 200, body: { proxy_url: listener.proxy_url, listener_secret: listener.listener_secret, ca_pem: listener.ca_pem } };
      } catch (error) {
        running = false;
        throw error;
      }
    },
  };
}
