import { createAuthEndpoint } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { z } from 'zod';
import type { AppDeps } from './app';
import { domainAllowed } from './config';
import { INTERNAL_SECRET_HEADER } from './hooks';

export const CLI_TOKEN = /^[A-Za-z0-9_-]{43}$/;

interface OwnerGrant {
  grant_id: string;
  org_id: string;
  user_id: string;
  email: string;
}

export function cliSigninPlugin(deps: AppDeps) {
  const { config } = deps;

  function internal(operation: 'redeem' | 'link', body: Record<string, string>) {
    return deps.fetch(new URL(`/internal/cli-link/${operation}`, config.canRegisterUrl!), {
      method: 'POST',
      headers: { 'content-type': 'application/json', [INTERNAL_SECRET_HEADER]: config.internalSecret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
      redirect: 'error',
    });
  }

  return {
    id: 'runbook-cli-signin',
    endpoints: {
      cliSignin: createAuthEndpoint('/sign-in/cli', { method: 'POST', body: z.object({ token: z.string().regex(CLI_TOKEN) }) }, async (ctx) => {
        const rejected = () => Response.json({ code: 'auth.cli_link_invalid', message: 'This sign-in link is unavailable. Issue a fresh link on the server.' }, { status: 401 });
        const unavailable = () => Response.json({ code: 'auth.unavailable', message: 'Sign-in could not be completed. Issue a fresh link on the server.' }, { status: 503 });
        const { token } = ctx.body;
        try {
          const response = await internal('redeem', { token });
          if (!response.ok) return response.status === 401 ? rejected() : unavailable();
          const grant = await response.json() as OwnerGrant;
          if (!grant.grant_id || !grant.org_id || !grant.user_id || !grant.email || !domainAllowed(config, grant.email)) return rejected();

          const adapter = ctx.context.internalAdapter;
          const existing = await adapter.findUserByEmail(grant.email);
          const user = existing?.user ?? await adapter.createUser({
            email: grant.email, emailVerified: true, name: grant.email.split('@')[0],
          }, { method: 'cli-signin' });
          if (!user || !user.emailVerified || user.email !== grant.email) return rejected();
          // The Rust host checks the active owner and exact directory link again.
          const linked = await internal('link', { grant_id: grant.grant_id, auth_user_id: user.id, email: user.email });
          if (!linked.ok) return linked.status === 401 ? rejected() : unavailable();

          // The ordinary session hook supplies MFA generation. The grant
          // supplies no factor proof and cannot satisfy the MFA gate.
          const session = await adapter.createSession(user.id, false);
          if (!session) return unavailable();
          await setSessionCookie(ctx, { session, user });
          return ctx.json({ status: true });
        } catch {
          return unavailable();
        }
      }),
    },
  } satisfies import('better-auth').BetterAuthPlugin;
}
