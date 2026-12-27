// The Hono app both entry points serve, and the `createAuth` factory (Shelf's
// shape). Better Auth only ever sees requests that pass the gateway below:
//   - an allowlist of Better Auth routes (everything else, every password route
//     included, is 404), filtered further by the enabled methods;
//   - the trusted-origin check on every unsafe /api/auth method (Shelf);
//   - sanitized bodies for the routes that take one;
//   - the domain restriction and the send-code limits before a code is sent.
import { CLI_TOKEN, cliSigninPlugin } from './cli-signin';
import { safeReturnTo } from './return-to';
import { betterAuth } from 'better-auth';
import { emailOTP } from 'better-auth/plugins';
import { APIError } from 'better-auth/api';
import { type GoogleProfile, verifyGoogleIdToken } from 'better-auth/social-providers';
import { Hono } from 'hono';
import { type AuthConfig, domainAllowed } from './config';
import { codeMessage, type MailTransport } from './email';
import { databaseHooks, type Fetch } from './hooks';
import { migrateCookieHeader, SESSION_COOKIE } from './cookies';
import { mountInternal, NONCE_HEADER, PROOF_HEADER, proofFor } from './internal';
import { type AuthStore, clientKey, LIMITS, sha256Hex } from './limits';
import { BROWSER_ROUTES, CLIENT_ENDPOINTS, METADATA_PATHS, RESOURCE_METADATA_PATHS, type GatewayDeps, type OAuthAuth, authServerMetadata, authorize, browserPage, clientEndpoint, oauthPlugins, resourceMetadata } from './oauth';

import { guardedAuthAdapter } from './mfa-generation';
import { MFA_ROUTES, PASSKEY_ASSERTION, allowedProofTime, deliverMfaNotifications, mfaEnrolled, mfaPlugins, prepareMfaRequest, requirePasskeyUv, securityPolicy } from './mfa';

export const BASE_PATH = '/api/auth';
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const SESSION_UPDATE_AGE_SECONDS = 24 * 60 * 60;
const SESSION_FRESH_AGE_SECONDS = 24 * 60 * 60;
const MAX_BODY_BYTES = 16 * 1024;

export interface AppDeps {
  config: AuthConfig;
  /** Better Auth's `database` option: the PostgreSQL Drizzle adapter. */
  database: Parameters<typeof betterAuth>[0]['database'];
  store: AuthStore;
  transport: MailTransport | null;
  /** Header Rust sets with the client IP. */
  clientIpHeader: string;
  /** Used for can-register; Better Auth's own Google calls use the global fetch. */
  fetch: Fetch;
}

/** The OTP identifier Better Auth's emailOTP plugin uses for sign-in codes. */
const otpIdentifier = (email: string) => `sign-in-otp-${email}`;

/**
 * Better Auth swallows errors thrown by sendVerificationOTP and answers 200, so a
 * failed delivery is recorded here against the request Better Auth hands the
 * plugin (Shelf's `delivery` object, made per request on a shared instance).
 */
const failedDeliveries = new WeakSet<Request>();

export function createAuth(deps: AppDeps) {
  const { config, transport, store } = deps;
  if (!config.origin || !config.secret) throw new Error('createAuth needs an origin and a secret');
  const google = config.google;
  return betterAuth({
    appName: 'The Runbook',
    baseURL: config.origin,
    basePath: BASE_PATH,
    secret: config.secret,
    database: typeof deps.database === 'function' ? guardedAuthAdapter(deps.database) : deps.database,
    trustedOrigins: [config.origin],
    telemetry: { enabled: false },
    // Better Auth's experimental tracing can stall its OAuth seed query under
    // Bun 1.3.12 in Kubernetes, leaving every request waiting for auth.$context.
    experimental: { instrumentation: { enabled: false } },
    emailAndPassword: { enabled: false },
    session: { expiresIn: SESSION_TTL_SECONDS, updateAge: SESSION_UPDATE_AGE_SECONDS, freshAge: SESSION_FRESH_AGE_SECONDS, additionalFields: {
      mfaVerifiedAt: { type: 'date', required: false, input: false },
      mfaMethod: { type: 'string', required: false, input: false },
      mfaGeneration: { type: 'number', required: false, input: false },
      publicationSessionId: { type: 'string', required: false, input: false },
    } },
    advanced: {
      // Better Auth only knows the __Secure- prefix, so it is off and the name
      // carries __Host- itself; Secure comes from the attributes (gate fix 7).
      cookiePrefix: config.secureCookies ? '__Host-runbook' : 'runbook',
      useSecureCookies: false,
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax', path: '/', secure: config.secureCookies },
      ipAddress: { ipAddressHeaders: [deps.clientIpHeader] },
    },
    // OAuth failures land on the web app's sign-in page with ?error=<code>.
    onAPIError: { errorURL: `${config.origin}/sign-in` },
    rateLimit: {
      enabled: true, storage: 'database', window: 60, max: 100,
      // The auth gateway reserves these attempts by account, factor and address.
      customRules: { '/sign-in/cli': { window: 3600, max: LIMITS.ipPerHour }, '/two-factor/verify-totp': false, '/two-factor/verify-backup-code': false },
    },
    databaseHooks: databaseHooks(config, deps.fetch, store),
    socialProviders: google
      ? {
          google: {
            clientId: google.clientId,
            clientSecret: google.clientSecret,
            prompt: 'select_account',
            // Replaces Better Auth's default, which decodes the ID token without
            // checking it: verify the signature against Google's JWKS, the
            // audience and the nonce, and refuse unverified emails (§18, D45).
            async getUserInfo(token: { idToken?: string; expectedIdTokenNonce?: string }) {
              if (!token.idToken) return null;
              const claims = await verifyGoogleIdToken({ token: token.idToken, audience: google.clientId, nonce: token.expectedIdTokenNonce });
              if (!claims || claims.email_verified !== true || typeof claims.email !== 'string' || typeof claims.sub !== 'string') return null;
              return {
                user: {
                  name: typeof claims.name === 'string' ? claims.name : '',
                  email: claims.email.toLowerCase(),
                  image: typeof claims.picture === 'string' ? claims.picture : undefined,
                  emailVerified: true,
                },
                data: claims as unknown as GoogleProfile,
              };
            },
          },
        }
      : {},
    plugins: [
      // MCP2: the OAuth 2.1 authorization server for remote MCP clients.
      ...oauthPlugins(config.origin),
      ...mfaPlugins(deps),
      ...(config.cliLinks ? [cliSigninPlugin(deps)] : []),
      ...(transport && config.email
      ? [
          emailOTP({
            otpLength: 6,
            expiresIn: 600,
            allowedAttempts: 5,
            storeOTP: 'hashed',
            rateLimit: { window: 60, max: 10 },
            async sendVerificationOTP({ email, otp, type }, ctx) {
              if (type !== 'sign-in') throw new APIError('BAD_REQUEST', { code: 'auth.invalid_request', message: 'Only sign-in codes are sent.' });
              try {
                await transport.send(codeMessage(config.email!.from, email, otp), otp);
              } catch {
                // An undelivered code must not stay usable. Never log the code or the provider error.
                await store.deleteVerification(otpIdentifier(email));
                if (ctx?.request) failedDeliveries.add(ctx.request);
              }
            },
          }),
        ]
      : []),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

type Json = Record<string, unknown>;
const problem = (status: number, code: string, message: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ code, message }), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

/** Better Auth routes this service exposes, by method and path below /api/auth. */
function allowedRoute(config: AuthConfig, method: string, path: string): boolean {
  const routes: string[] = [
    'GET /ok',
    'GET /get-session',
    'POST /sign-out',
    'GET /list-sessions',
    'POST /revoke-session',
    'POST /revoke-sessions',
    'POST /revoke-other-sessions',
  ];
  if (config.cliLinks) routes.push('POST /sign-in/cli');
  if (config.methods.includes('email')) routes.push('POST /email-otp/send-verification-otp', 'POST /sign-in/email-otp');
  if (config.methods.includes('google')) routes.push('POST /sign-in/social', 'GET /callback/google');
  const m = method === 'HEAD' ? 'GET' : method;
  return routes.includes(`${m} ${path}`) || MFA_ROUTES.has(`${m} ${path}`) || CLIENT_ENDPOINTS.has(`${m} ${path}`) || BROWSER_ROUTES.has(`${m} ${path}`);
}

async function readJson(request: Request, limit = MAX_BODY_BYTES): Promise<Json | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > limit) return null;
  const text = await request.text();
  if (text.length > limit) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
  } catch {
    return null;
  }
}

function withBody(request: Request, body: Json): Request {
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  headers.set('content-type', 'application/json');
  return new Request(request.url, { method: request.method, headers, body: JSON.stringify(body) });
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,253}$/;
const normalizeEmail = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length <= 254 && EMAIL.test(email) && email.lastIndexOf('.') > email.indexOf('@') ? email : null;
};
/** A same-origin relative path: no scheme, no `//host`, no backslashes. */
const localPath = (value: unknown) => typeof value === 'string' && /^\/(?![/\\])[^\\\s]*$/.test(value) && value.length <= 512;

export interface App {
  fetch(request: Request): Promise<Response>;
}

/**
 * Builds the app. `auth` is null when no method is configured: the service
 * still runs, reports `methods: []` and answers /api/auth with 503.
 */
export function createApp(deps: AppDeps, auth: Auth | null): App {
  const { config } = deps;
  const app = new Hono();
  app.use('*', async (c, next) => {
    // Complete the OAuth plugin's database setup before handling a request.
    if (auth) await auth.$context;
    await next();
    c.header('cache-control', 'no-store');
    c.header('x-content-type-options', 'nosniff');
    const proof = await proofFor(config.internalSecret, c.req.header(NONCE_HEADER));
    if (proof) c.header(PROOF_HEADER, proof);
  });
  mountInternal(app, config, auth, deps);
  const gateway: GatewayDeps | null = auth
    ? {
        origin: config.origin!,
        emailEnabled: config.methods.includes('email'),
        clientIpHeader: deps.clientIpHeader,
        auth: auth as unknown as OAuthAuth,
        self: (request) => app.fetch(request) as Promise<Response>,
        async admitRegistration(ip) {
          const now = Date.now();
          const key = `register:${await sha256Hex(clientKey(ip))}`;
          if (!(await deps.store.claim(key, now, 0, LIMITS.registrationsPerDay, LIMITS.dayMs))) return false;
          await deps.store.sweepIdleClients(now - LIMITS.idleClientMs);
          return true;
        },
      }
    : null;

  // MCP2: RFC 8414 authorization server metadata (the issuer is {origin}/api/auth).
  for (const path of METADATA_PATHS) {
    app.on(['GET', 'HEAD'], path, (c) => (gateway ? authServerMetadata(gateway.auth)(c.req.raw) : problem(404, 'auth.not_found', 'Route not found.')));
  }
  // RFC 9728 metadata for the Rust `/mcp`, which names this server.
  for (const path of RESOURCE_METADATA_PATHS) {
    app.on(['GET', 'HEAD'], path, (c) => (gateway ? resourceMetadata(gateway.origin, c.req.method) : problem(404, 'auth.not_found', 'Route not found.')));
  }

  app.all(`${BASE_PATH}/*`, async (c) => {
    if (!auth) {
      return problem(503, 'auth.not_configured', 'No sign-in method is configured. Set RUNBOOK_SMTP_URL and RUNBOOK_SMTP_FROM for email codes, or RUNBOOK_GOOGLE_CLIENT_ID and RUNBOOK_GOOGLE_CLIENT_SECRET for Google, plus RUNBOOK_AUTH_SECRET.');
    }
    const raw = c.req.raw;
    const url = new URL(raw.url);
    const path = url.pathname.slice(BASE_PATH.length);
    if (path.endsWith('/') || path.includes('//') || path.includes('%') || !allowedRoute(config, raw.method, path)) {
      return problem(404, 'auth.not_found', 'Route not found.');
    }
    const route = `${raw.method === 'HEAD' ? 'GET' : raw.method} ${path}`;
    // MCP2: token, registration, revocation and introspection are called by
    // OAuth clients, not browsers: no Origin check, and cookies are dropped.
    if (gateway && CLIENT_ENDPOINTS.has(route)) return clientEndpoint(gateway, raw);
    const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(raw.method);
    // Shelf's trusted-origin check: browser auth mutations need our exact origin,
    // with or without a session cookie.
    if (unsafe && raw.headers.get('origin') !== config.origin) return problem(403, 'auth.csrf', 'Request origin is not allowed.');

    if (gateway && (route === 'GET /oauth2/authorize' || BROWSER_ROUTES.has(route))) {
      // Gate fix 7's legacy session cookie works on the OAuth pages too.
      const legacy = migrateCookieHeader(raw.headers.get('cookie'), config.secureCookies);
      let browser = raw;
      if (legacy) {
        const headers = new Headers(raw.headers);
        headers.set('cookie', legacy);
        browser = new Request(raw.url, { method: raw.method, headers, body: raw.method === 'GET' ? undefined : await raw.arrayBuffer() });
      }
      if (route === 'GET /oauth2/authorize' || path === '/oauth/consent') {
        const session = await auth.api.getSession({ headers: browser.headers, query: { disableRefresh: true } });
        if (session) {
          const policy = await securityPolicy(auth, deps, session);
          if (!policy) return problem(503, 'auth.unavailable', 'The organization security policy could not be checked.');
          if (policy.mfa_partial) {
            // The consent form can be posted after a policy change. Return
            // through the same GET consent URL to retry with a fresh session.
            const query = raw.method === 'POST' ? new URLSearchParams(await browser.clone().text()).get('oauth_query') : url.search.slice(1);
            const resume = safeReturnTo(`${url.pathname}${query ? `?${query}` : ''}`, config.origin!);
            if (!resume) return problem(400, 'auth.invalid_request', 'Invalid authorization continuation.');
            return new Response(null, { status: 303, headers: { location: `/settings/security?return_to=${encodeURIComponent(resume)}` } });
          }
        }
      }
      return route === 'GET /oauth2/authorize' ? authorize(gateway, browser) : browserPage(gateway, browser, path);
    }

    let request = raw;
    let otpEmail: string | null = null;
    if (path === '/sign-in/cli') {
      const body = url.search ? null : await readJson(raw, 512);
      if (!body || Object.keys(body).length !== 1 || typeof body.token !== 'string' || !CLI_TOKEN.test(body.token)) {
        return problem(401, 'auth.cli_link_invalid', 'This sign-in link is unavailable. Issue a fresh link on the server.');
      }
      request = withBody(raw, { token: body.token });
    } else if (path === '/email-otp/send-verification-otp' || path === '/sign-in/email-otp') {
      const body = await readJson(raw);
      const email = normalizeEmail(body?.email);
      otpEmail = email;
      if (!body || !email) return problem(400, 'auth.invalid_email', 'A valid email address is required.');
      if (!domainAllowed(config, email)) return problem(403, 'auth.domain_not_allowed', 'This email domain cannot sign in here.');
      if (path === '/email-otp/send-verification-otp') {
        if (body.type !== 'sign-in') return problem(400, 'auth.invalid_request', 'Only sign-in codes are sent.');
        // Per client first: the address is what an abuser varies (Shelf).
        const now = Date.now();
        // Rust sets this header from the peer or from a trusted proxy.
        const ip = clientKey(raw.headers.get(deps.clientIpHeader));
        if (!(await deps.store.claim(`ip:${await sha256Hex(ip)}`, now, 0, LIMITS.ipPerHour))) {
          return problem(429, 'auth.rate_limited', 'Too many sign-in codes requested from this address. Try again later.', { 'retry-after': '3600' });
        }
        // Gate fix 7: an address that signed in from here before has its own
        // allowance, so strangers asking for its codes cannot lock its owner out.
        const pair = await sha256Hex(`${email}\n${ip}`);
        const known = await deps.store.known(`known:${pair}`, now - LIMITS.knownForMs);
        const emailKey = known ? `email-known:${pair}` : `email:${await sha256Hex(email)}`;
        if (!(await deps.store.claim(emailKey, now, LIMITS.emailGapMs, known ? LIMITS.knownEmailPerHour : LIMITS.emailPerHour))) {
          return problem(429, 'auth.rate_limited', 'Please wait a minute before requesting another code.', { 'retry-after': '60' });
        }
        request = withBody(raw, { email, type: 'sign-in' });
      } else {
        if (typeof body.otp !== 'string' || !/^\d{6}$/.test(body.otp)) return problem(400, 'auth.invalid_code', 'Enter the 6-digit code from the email.');
        // Names, images and any other fields stay out: the Rust directory owns profiles.
        request = withBody(raw, { email, otp: body.otp });
      }
    } else if (path === '/sign-in/social') {
      const body = await readJson(raw);
      if (!body || body.provider !== 'google' || 'idToken' in body) return problem(400, 'auth.invalid_request', 'Only Google sign-in by redirect is supported.');
      const forwarded: Json = { provider: 'google', callbackURL: body.callbackURL ?? '/' };
      for (const key of ['callbackURL', 'errorCallbackURL', 'newUserCallbackURL'] as const) {
        if (body[key] === undefined) continue;
        if (!localPath(body[key])) return problem(400, 'auth.invalid_callback', `${key} must be a path on this origin.`);
        forwarded[key] = body[key];
      }
      request = withBody(raw, forwarded);
    } else if (unsafe) {
      // Session routes (sign-out, revoke-*): pass through with a bounded JSON body, if any.
      const text = await raw.text();
      let body: unknown = {};
      try {
        body = text.trim() === '' ? {} : JSON.parse(text);
      } catch {
        body = null;
      }
      if (text.length > MAX_BODY_BYTES || !body || typeof body !== 'object' || Array.isArray(body)) {
        return problem(400, 'auth.invalid_request', 'Expected a small JSON body.');
      }
      request = withBody(raw, body as Json);
    }
    // Gate fix 7: a pre-__Host- session cookie still signs in for one release.
    const migrated = migrateCookieHeader(request.headers.get('cookie'), config.secureCookies);
    if (migrated) {
      const headers = new Headers(request.headers);
      headers.set('cookie', migrated);
      const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer();
      request = new Request(request.url, { method: request.method, headers, body });
    }
    if (['/list-sessions', '/revoke-session', '/revoke-sessions', '/revoke-other-sessions'].includes(path)) {
      const current = await auth.api.getSession({ headers: request.headers, query: { disableRefresh: true } });
      if (current) {
        const policy = await securityPolicy(auth, deps, current);
        if (!policy) return problem(503, 'auth.unavailable', 'The organization security policy could not be checked.');
        if (policy.mfa_partial || await mfaEnrolled(auth, current.user) && allowedProofTime(current.session, policy) === null) {
          return problem(403, 'auth.mfa_required', 'Verify a second factor first.');
        }
        if (path === '/revoke-session') {
          const { session_id: id } = await request.json() as { session_id?: unknown };
          if (typeof id !== 'string' || id.length === 0 || id.length > 256) {
            return problem(400, 'auth.invalid_request', 'A session ID is required.');
          }
          const { adapter } = await auth.$context;
          const target = await adapter.findOne<{ token: string }>({
            model: 'session', where: [{ field: 'id', value: id }, { field: 'userId', value: current.user.id }],
          });
          if (!target) return Response.json({ status: true });
          request = withBody(request, { token: target.token });
        }
      }
    }
    if (MFA_ROUTES.has(route)) {
      const prepared = await prepareMfaRequest(auth, deps, path, request);
      if (prepared instanceof Response) return prepared;
      request = prepared;
    }
    let response = await requirePasskeyUv(path, await auth.handler(request));
    if (path === '/two-factor/generate-backup-codes' && response.ok) {
      const current = await auth.api.getSession({ headers: request.headers, query: { disableRefresh: true } });
      if (current) await deliverMfaNotifications(deps, current.user.id);
    }
    if (path === PASSKEY_ASSERTION && (response.status === 400 || response.status === 401)) {
      const error = await response.clone().json().catch(() => null) as { code?: string } | null;
      if (error?.code === 'PASSKEY_NOT_FOUND' || error?.code === 'AUTHENTICATION_FAILED') {
        return problem(401, 'auth.passkey_assertion_failed', 'Could not verify this passkey.');
      }
    }
    if (response.status === 403 && (path === '/passkey/generate-register-options' || path === '/passkey/verify-registration')) {
      const error = await response.clone().json().catch(() => null) as { code?: string } | null;
      if (error?.code === 'SESSION_NOT_FRESH') {
        return problem(403, 'auth.sign_in_again', 'Sign in again to add a passkey.');
      }
    }
    if (path === '/list-sessions' && response.ok) {
      const sessions = await response.json() as Json[];
      for (const session of sessions) delete session.token;
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      response = Response.json(sessions, { status: response.status, headers });
    }
    if (failedDeliveries.has(request)) {
      return problem(503, 'auth.email_unavailable', 'We could not send your code. Please try again in a minute.');
    }
    if (path === '/sign-in/email-otp' && response.status === 400 && otpEmail) {
      const error = await response.clone().json().catch(() => null) as { code?: string } | null;
      if (error?.code === 'INVALID_OTP' || error?.code === 'OTP_EXPIRED') {
        await deps.store.failedSignin(otpEmail);
      }
    }
    if (path === '/sign-in/email-otp' && response.status === 200 && otpEmail) {
      // Gate fix 7: this client address has proved this mailbox.
      await deps.store.markKnown(`known:${await sha256Hex(`${otpEmail}\n${clientKey(raw.headers.get(deps.clientIpHeader))}`)}`, Date.now());
    }
    if (migrated && response.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE.https}=`))) {
      // The new name is set (sign-in, renewal or sign-out): retire the old one.
      response = new Response(response.body, response);
      response.headers.append('set-cookie', `${SESSION_COOKIE.legacy}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`);
    }
    return response;
  });

  app.all('*', () => problem(404, 'auth.not_found', 'Route not found.'));
  return { fetch: (request: Request) => app.fetch(request) as Promise<Response> };
}
