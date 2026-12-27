import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Schemas } from '../../api/client';
import { VAULT_ERROR_MESSAGES } from './vault-storage';

export type RunnerStatus = Schemas['RunnerStatusView'];
// Installation version comes from runner-api. Worker releases can differ.
export function supportsRunner06(version: RunnerStatus['version']) {
  const match = /^(\d+)\.(\d+)\.\d+$/.exec(version ?? '');
  return !!match && (Number(match[1]) > 0 || Number(match[2]) >= 6);
}

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
const corePath = '/v1/runners/{ri}/proxy/{*path}';
export const runnerStatusKey = (org?: string) => ['runner-status', org] as const;
const runnerKey = (install?: string) => ['runner-proxy', install] as const;

export function useRunnerStatus(org?: string) {
  return useQuery({
    queryKey: runnerStatusKey(org),
    enabled: Boolean(org),
    refetchInterval: 30_000,
    retry: false,
    queryFn: async ({ signal }) => {
      const result = await api.GET('/v1/orgs/{org}/runner', {
        params: { path: { org: org! } },
        signal,
      });
      return result.data;
    },
  });
}

class VaultIdentityMissing extends Error {}

export async function runnerVaultIdentity(org: string, install: string) {
  const result = await api.GET('/v1/orgs/{org}/runner', {
    params: { path: { org } },
    cache: 'no-store',
  });
  if (result.data?.install_id !== install) throw new Error('Runner installation changed');
  if (!result.data.vault_identity_key) {
    throw new VaultIdentityMissing(
      'Ask an organization owner to register the vault identity before entering or rotating credentials.',
    );
  }
  return result.data.vault_identity_key;
}

export function proxyPath(install: string, path: string) {
  const segments = [install, ...path.split('?')[0]!.slice(1).split('/')];
  if (
    !path.startsWith('/') ||
    segments.some((s) => !/^[A-Za-z0-9_.:-]+$/.test(s) || s === '.' || s === '..')
  ) {
    throw new Error('Invalid runner route');
  }
  return `/v1/runners/${install}/proxy/runner/v1${path}`;
}

export async function runnerRequest<T>(
  install: string,
  path: string,
  method: Method = 'GET',
  body?: unknown,
  signal?: AbortSignal,
  key?: string,
): Promise<T> {
  const url = proxyPath(install, path);
  const options = {
    params: { header: { 'X-Runbook-CSRF': '1' as const }, path: { ri: install, path } },
    pathSerializer: (template: string) => template.replace(corePath, url),
    signal,
    ...(key && { headers: { 'Idempotency-Key': key } }),
    parseAs: 'text' as const,
  };
  const result =
    method === 'GET' || method === 'DELETE'
      ? await api.request(method === 'GET' ? 'get' : 'delete', corePath, options)
      : await api.request(method.toLowerCase() as 'post' | 'patch' | 'put', corePath, {
          ...options,
          body: body as never,
        });
  const data: unknown = result.data;
  const value = typeof data === 'string' ? data : '';
  const contentType = result.response.headers.get('content-type') ?? '';
  return (
    value && !contentType.startsWith('text/event-stream') ? JSON.parse(value) : value || undefined
  ) as T;
}

export function runnerQueryOptions<T>(
  status: RunnerStatus | undefined,
  path: string,
  enabled = true,
) {
  const install = status?.install_id ?? undefined;
  return {
    queryKey: [...runnerKey(install), path],
    enabled: Boolean(install && status?.status === 'online' && enabled),
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      runnerRequest<T>(install!, path, 'GET', undefined, signal),
    retry: false as const,
  };
}

export function useRunnerQuery<T>(status: RunnerStatus | undefined, path: string, enabled = true) {
  return useQuery(runnerQueryOptions<T>(status, path, enabled));
}

export function useRunnerMutation(status: RunnerStatus | undefined) {
  const queryClient = useQueryClient();
  const install = status?.install_id ?? undefined;
  return useMutation({
    mutationFn: (action: { path: string; method: Method; body?: unknown; key?: string }) => {
      if (!install || status?.status !== 'online') throw new Error('Runner is offline');
      return runnerRequest<unknown>(
        install,
        action.path,
        action.method,
        action.body,
        undefined,
        action.key,
      );
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: runnerKey(install) }),
  });
}

/** The runner's error code of a failed request, if it has one. */
export function runnerErrorCode(error: unknown) {
  if (!(error instanceof ApiError)) return undefined;
  const reason = error.body.error as { code?: string } | undefined;
  return reason?.code ?? error.code;
}

export function runnerError(error: unknown) {
  if (error instanceof VaultIdentityMissing) return error.message;
  if (error instanceof ApiError) {
    const reason = error.body.error as { code?: string; message?: string } | undefined;
    const code = reason?.code ?? error.code;
    const requestId = error.requestId ? ` Request ID: ${error.requestId}.` : '';
    if (code === 'runner.proposal_stale') {
      const detail = error.body.error as { reason?: unknown } | undefined;
      const reason = typeof detail?.reason === 'string' ? detail.reason.replaceAll('_', ' ') : '';
      return (
        (reason
          ? 'Changed since review · ' + reason + '. '
          : 'The reviewed configuration changed. ') + 'Submit a new proposal.'
      );
    }
    if (code === 'proposal.expired') return 'This proposal expired.';
    if (code === 'proposal.closed') return 'This proposal was already decided.';
    if (code === 'runner.config_policy_changed')
      return 'Another administrator changed these permissions. Reload to review them.';
    if (code === 'catalog.in_use')
      return 'This item is still in use. Remove its references and try again.';
    if (code === 'agent.version_conflict')
      return 'Someone saved a newer agent version. Copy your edits, reload, and review the changes before saving again.';
    if (error.status === 502 && code === 'anthropic.vault_unavailable')
      return `The runner could not reach Anthropic’s vault service. Check the runner’s network and Anthropic provider credentials.${requestId}`;
    if (Object.hasOwn(VAULT_ERROR_MESSAGES, code)) return VAULT_ERROR_MESSAGES[code]!;
    if (code === 'runner.oauth_clock_skew')
      return 'The vault’s signed authorization is outside the accepted time window. Check the vault and Runbook clocks.';
    if (code.startsWith('oauth.') && reason?.message) return reason.message;
    if (error.status === 403) return 'You do not have access to this runner operation.';
    if (error.status === 404) return 'This runner resource is unavailable.';
    if (error.status === 503 && code === 'runner.offline')
      return 'Runner is unavailable. Try again when it is online.';
    if (error.status === 409) {
      if (code === 'credential.revoked')
        return 'The credential is revoked. Re-create it to use it again.';
      return reason?.message ?? 'This resource changed. Refresh and try again.';
    }
    if (error.status < 500) {
      if (error.errors.length)
        return error.errors.map(({ path, message }) => `${path}: ${message}`).join(' ');
      return reason?.message ?? 'The runner rejected this request.';
    }
    return `The runner could not complete this operation.${requestId}`;
  }
  if (error instanceof TypeError)
    return 'Could not reach the runner. Check your connection and try again.';
  return error instanceof Error ? error.message : 'The runner returned an unexpected response.';
}

export type Items<T> = { items: T[]; archived?: true; archived_at?: string };
export type Row = Record<string, unknown>;
