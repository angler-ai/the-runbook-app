// Client for runner-api's Anthropic internal routes, over the worker's
// authenticated `request` (bearer process token, timeouts, error mapping).
import type {
  AnthropicApi, AnthropicSessionRow, AnthropicStep, ClaimedSession, ExpiredSession, InternalRequest, PendingEnvironment,
  SessionLookup,
} from './types.ts';

const enc = encodeURIComponent;

export function anthropicApi(request: InternalRequest): AnthropicApi {
  const list = async <T = AnthropicSessionRow>(route: string) =>
    (await request<{ sessions: T[] }>('api', route, { method: 'GET' })).sessions;
  return {
    step: (stepRunId, claimId, capability, profile) => request<AnthropicStep>('api', '/internal/anthropic/step',
      { body: { step_run_id: stepRunId, claim_id: claimId, capability, ...(profile && { profile }) } }),
    verifyModel: (stepRunId, claimId, capability, profile, verification) =>
      request<void>('api', '/internal/anthropic/model/verified', {
        timeoutMs: 2000, body: { step_run_id: stepRunId, claim_id: claimId, capability, profile, verification },
      }),
    recordAgent: (versionId, body) => request<void>('api', `/internal/anthropic/agents/${enc(versionId)}`,
      { method: 'PUT', body }),
    recordEnvironment: (versionId, body) => request<void>('api', `/internal/anthropic/environments/${enc(versionId)}`,
      { method: 'PUT', body }),
    pendingEnvironments: async () => (await request<{ environments: PendingEnvironment[] }>('api',
      '/internal/anthropic/environments/pending', { method: 'GET' })).environments,
    claimEnvironment: async (versionId, body) => {
      try {
        return (await request<{ claim_id: string }>('api', `/internal/anthropic/environments/${enc(versionId)}/claim`,
          { body })).claim_id;
      } catch (error) {
        if ((error as { status?: number }).status === 409) return null;
        throw error;
      }
    },
    releaseEnvironmentClaim: (versionId, providerId, claimId) => request<void>('api',
      `/internal/anthropic/environments/${enc(versionId)}/claim?provider_id=${enc(providerId)}&claim_id=${enc(claimId)}`,
      { method: 'DELETE' }),
    putSession: (row) => request<void>('api', `/internal/anthropic/sessions/${enc(row.step_run_id)}`,
      { method: 'PUT', body: row }),
    claimOwner: (stepRunId, body) => request<ClaimedSession>('api',
      `/internal/anthropic/sessions/${enc(stepRunId)}/claim-owner`, { body }),
    supersedeSessions: async (stepRunId, body) => (await request<{ sessions: ClaimedSession[] }>('api',
      `/internal/anthropic/sessions/${enc(stepRunId)}/supersede`, { body })).sessions,
    markDeleted: (stepRunId, claimId) => request<void>('api', `/internal/anthropic/sessions/${enc(stepRunId)}/deleted`,
      { body: { claim_id: claimId } }),
    staleSessions: (olderThanMs) => list(
      `/internal/anthropic/sessions/stale?owner_older_than_ms=${Math.max(0, Math.floor(olderThanMs))}`),
    sessionBySession: async (sessionId, signal) => (await request<SessionLookup | undefined>('api',
      `/internal/anthropic/sessions/by-session/${enc(sessionId)}`, { method: 'GET', ignoreMissing: true, signal })) ?? null,
    expiredSessions: (olderThanMs, afterSessionId) => list<ExpiredSession>(
      `/internal/anthropic/sessions/expired?older_than_ms=${Math.max(0, Math.floor(olderThanMs))}` +
      (afterSessionId ? `&after_session_id=${enc(afterSessionId)}` : '')),
    settleSession: (stepRunId, body) => request<void>('api', `/internal/anthropic/sessions/${enc(stepRunId)}/settle`,
      { body }),
    reportState: (runnerId, state) => request<void>('api', `/internal/runners/${enc(runnerId)}/state`, { body: state }),
    audit: (event) => request<void>('api', '/internal/anthropic/audit', { body: event }),
  };
}
