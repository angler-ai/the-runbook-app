import { AWS_IDENTITY_BODY, AWS_KEYS, awsTestDestination } from '@runbook/runner-shared/aws-services';
import type { GatewayTestRequest, GatewayTestResponse, MaterialPush } from '@runbook/runner-shared/contracts/internal';
import { allowsManagedTest } from '@runbook/runner-shared/request-policy';
import { HttpError, type Route } from '@runbook/runner-shared/http';
import { materialValues, type MaterialStore } from '../material.ts';
import { awsKeys } from './aws.ts';
import { pinnedFetch } from './fetch.ts';
import { connectUpstream, UpstreamAccessBlocked } from '../mcp/upstream.ts';
import { injectHeader } from './inject.ts';
import { signSigV4 } from './sigv4.ts';

/** STS GetCallerIdentity, the one AWS call every key may make. Fixed here, whatever the vault asked for. */
function awsIdentityRequest(release: MaterialPush, request: GatewayTestRequest['request']) {
  const destination = awsTestDestination(release.binding);
  if (release.delivery !== 'proxy' || !destination || request.method !== 'POST' || request.body !== AWS_IDENTITY_BODY ||
      request.headers !== undefined || request.url !== `https://${destination.host}/`) throw new Error('invalid destination');
  const headers = new Headers({ host: destination.host, 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' });
  signSigV4({ method: 'POST', path: '/', query: [], headers, body: Buffer.from(AWS_IDENTITY_BODY) }, awsKeys(release), 'sts', destination.region);
  // The client sets the same Host from the URL.
  headers.delete('host');
  return { url: new URL(request.url), headers };
}

function requestFor(release: MaterialPush, request: GatewayTestRequest['request']) {
  const url = new URL(request.url);
  const binding = release.binding;
  const method = request.method;
  if (!['GET', 'HEAD', 'POST'].includes(method) || url.username || url.password || url.hash) throw new Error('invalid destination');
  if (release.delivery === 'mcp') {
    if (method !== 'POST' || JSON.parse(request.body ?? 'null')?.method !== 'initialize' || request.url !== binding.url || url.protocol !== 'https:') throw new Error('invalid destination');
  } else if (release.delivery === 'model') {
    const path = binding.provider === 'anthropic' ? '/v1/models' : '/models';
    if (method !== 'GET' || request.url !== `${binding.endpoint}${path}` ||
        (url.protocol !== 'https:' && !(binding.provider === 'openai-compatible' && url.protocol === 'http:' &&
          process.env.RUNNER_ALLOW_HTTP_MODEL_ENDPOINTS === 'true'))) {
      throw new Error('invalid destination');
    }
  } else if (release.delivery === 'proxy') {
    const host = Array.isArray(binding.hosts) ? binding.hosts[0] : undefined;
    const test = binding.test as { method?: string; path?: string } | undefined;
    if ((method !== 'GET' && method !== 'HEAD') || typeof host !== 'string' || !host ||
        !test || method !== test.method || typeof test.path !== 'string' || !test.path.startsWith('/') ||
        request.body !== undefined || request.headers !== undefined || binding.auth_placement !== undefined ||
        request.url !== `https://${host}${test.path}` || url.origin !== new URL(`https://${host}`).origin) {
      throw new Error('invalid destination');
    }
  } else {
    throw new Error('invalid destination');
  }
  return url;
}

export function testConnectionRoute(store: MaterialStore, send = pinnedFetch): Route {
  return {
    method: 'POST', path: '/internal/test', callers: ['vault'],
    async handle({ body }) {
      const input = body as GatewayTestRequest | undefined;
      const release = input && typeof input.release_id === 'string' ? store.get(input.release_id) : undefined;
      if (!release || release.step_run_id !== `test:${release.release_id}` || !input?.request) {
        throw new HttpError(404, 'material.unavailable', 'test release unavailable');
      }
      if (release.delivery === 'proxy' && release.binding.request_policy !== undefined) {
        const test = release.binding.test as { method: string; path: string } | undefined;
        // Older vaults also bound a missing test to /. Every other path was explicit.
        // Google identity probes must always match a fixed read route.
        const explicit = release.credential_type !== 'google-identity' && (test?.path !== '/' || release.explicit_test_path === true);
        if (!test || !allowsManagedTest(release.binding.request_policy, test.method, test.path, explicit)) {
          throw new HttpError(422, 'credential.test_read_required', 'Configure a fixed GET or HEAD connection test.');
        }
      }
      let result: GatewayTestResponse;
      try {
        const request = input.request;
        if (release.binding.type === AWS_KEYS) {
          const { url, headers } = awsIdentityRequest(release, request);
          const response = await send(url, { headers, method: 'POST', body: AWS_IDENTITY_BODY, redirect: 'error',
            signal: AbortSignal.any([AbortSignal.timeout(10_000), store.signal(release)]) });
          await response.body?.cancel();
          return { body: { outcome: 'response', status: response.status } satisfies GatewayTestResponse };
        }
        let url = requestFor(release, request);
        const oauth = release.material.mcp_oauth;
        if (oauth) {
          const upstream = await connectUpstream(url.href, 'streamable-http', async () => ({
            headers: { authorization: `Bearer ${oauth.access_token}` },
            oauth: { release_id: release.release_id, token_version: oauth.token_version },
            signal: store.signal(release),
          }), AbortSignal.timeout(10_000));
          try {
            await upstream.list();
          } finally {
            await upstream.close();
          }
          return { body: { outcome: 'response', status: 200 } satisfies GatewayTestResponse };
        }
        const headers = new Headers();
        for (const name of ['accept', 'content-type', 'anthropic-version']) {
          const value = request.headers?.[name];
          if (typeof value === 'string') headers.set(name, value);
        }
        const fields = materialValues(release.material);
        if (fields.length !== 1 || !fields[0]) throw new Error('test material unavailable');
        // As on the proxy, unmanaged generic secrets have no auth header.
        // Substitute only the literal marker in the already verified binding.
        if (release.delivery === 'proxy' && release.material.fields.value && release.binding.request_policy === undefined) {
          const target = new URL(request.url.replace('{}', () => encodeURIComponent(fields[0]!)));
          if (target.origin !== url.origin) throw new Error('invalid destination');
          url = target;
        } else {
          injectHeader(headers, release.binding, fields[0]);
        }
        const response = await send(url, {
          headers, method: request.method,
          ...(request.method === 'POST' && typeof request.body === 'string' && { body: request.body }),
          signal: AbortSignal.any([AbortSignal.timeout(10_000), store.signal(release)]), redirect: 'error',
        });
        await response.body?.cancel();
        result = { outcome: 'response', status: response.status };
      } catch (error) {
        if (error instanceof UpstreamAccessBlocked) {
          return { body: { outcome: 'response', status: (error.data as { kind?: string })?.kind === 'insufficient_scope' ? 403 : 401 } };
        }
        const code = (error as { cause?: { code?: unknown } }).cause?.code;
        const tls = typeof code === 'string' && /^(ERR_TLS_|CERT_|UNABLE_TO_VERIFY_|DEPTH_ZERO_)/.test(code);
        result = { outcome: tls ? 'tls' : 'unreachable' };
      }
      return { body: result };
    },
  };
}
