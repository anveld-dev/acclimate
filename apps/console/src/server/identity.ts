import * as oidc from 'openid-client';
import { randomBytes } from 'node:crypto';
import type { Environment } from './selection';
import { assertConsoleConfiguration, canonicalRequestUrl } from './configuration';
import { reportFailure } from './failure-log';
import { seal, unseal } from './sealed';
import { validateReturnDestination } from '../lib/return-destination';

const FLOW_COOKIE = 'acclimate_oidc_flow';
const FLOW_PURPOSE = 'acclimate-oidc-flow';
const SESSION_COOKIE = 'acclimate_session';
const TTL = 300_000;
const DISCOVERY_TTL = 900_000;
const DISCOVERY_MIN_AGE = 60_000;
const MAX_CONSUMED = 10_000;
type Flow = { state: string; verifier: string; nonce: string; expires: number; returnTo: string };
// Authorization errors a provider may send to the callback (RFC 6749 4.1.2.1, OpenID Connect 3.1.2.6).
const PROVIDER_ERRORS = new Set([
  'access_denied',
  'account_selection_required',
  'consent_required',
  'interaction_required',
  'invalid_request',
  'invalid_scope',
  'login_required',
  'server_error',
  'temporarily_unavailable',
  'unauthorized_client',
  'unsupported_response_type',
]);
/**
 * The attempt ended without an identity and a new one can succeed: the person cancelled, the
 * provider answered the callback with an error, or the code was already spent. Any other failure
 * is a configuration or provider fault.
 */
export class SignInRejected extends Error {
  constructor(readonly code: string) {
    super('Sign-in was not completed.');
    this.name = 'SignInRejected';
  }
}
export type IdentityProvider = {
  authorization(
    env: Environment,
    state: string,
    verifier: string,
    nonce: string,
    forceLogin?: boolean,
  ): Promise<string>;
  claims(
    env: Environment,
    url: URL,
    state: string,
    verifier: string,
    nonce: string,
  ): Promise<{
    iss: string;
    sub: string;
    displayName?: string;
    email?: string;
    emailVerified?: boolean;
  }>;
};
async function configuration(env: Environment) {
  const config = await oidc.discovery(
    new URL(env.CONSOLE_OIDC_ISSUER!),
    env.CONSOLE_OIDC_CLIENT_ID!,
    env.CONSOLE_OIDC_CLIENT_SECRET!,
  );
  oidc.enableNonRepudiationChecks(config);
  return config;
}
/**
 * openid-client fetches provider metadata on every `discovery()` call and gives each
 * Configuration an empty signing-key cache, so one Configuration is kept per provider settings.
 * A rejected discovery is not kept. A provider that moves an endpoint is picked up when the entry
 * expires, or sooner when a code exchange fails for a reason the provider did not report. An entry
 * younger than a minute is kept, so failed callbacks cannot force a discovery per request.
 */
function rememberDiscovery(discover: typeof configuration, now: () => number) {
  let entry:
    | { settings: string; expires: number; config: ReturnType<typeof configuration> }
    | undefined;
  return {
    load(env: Environment) {
      const settings = JSON.stringify([
        env.CONSOLE_OIDC_ISSUER,
        env.CONSOLE_OIDC_CLIENT_ID,
        env.CONSOLE_OIDC_CLIENT_SECRET,
      ]);
      if (!entry || entry.settings !== settings || entry.expires <= now()) {
        const next = { settings, expires: now() + DISCOVERY_TTL, config: discover(env) };
        entry = next;
        next.config.catch(() => {
          if (entry === next) entry = undefined;
        });
      }
      return entry.config;
    },
    forget() {
      if (entry && now() - (entry.expires - DISCOVERY_TTL) >= DISCOVERY_MIN_AGE) entry = undefined;
    },
  };
}
function rejection(error: unknown) {
  if (error instanceof oidc.AuthorizationResponseError)
    return new SignInRejected(PROVIDER_ERRORS.has(error.error) ? error.error : 'provider_error');
  if (error instanceof oidc.ResponseBodyError && error.error === 'invalid_grant')
    return new SignInRejected('invalid_grant');
}
export function createOidcProvider(discover = configuration, now = Date.now): IdentityProvider {
  const discovery = rememberDiscovery(discover, now);
  return {
    async authorization(env, state, verifier, nonce, forceLogin) {
      const config = await discovery.load(env);
      return oidc.buildAuthorizationUrl(config, {
        redirect_uri: `${env.CONSOLE_ORIGIN}/auth/callback`,
        scope: 'openid profile email',
        response_type: 'code',
        state,
        nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
        ...(forceLogin ? { prompt: 'login' } : {}),
      }).href;
    },
    async claims(env, url, state, verifier, nonce) {
      const config = await discovery.load(env);
      const tokens = await oidc
        .authorizationCodeGrant(config, url, {
          expectedState: state,
          expectedNonce: nonce,
          pkceCodeVerifier: verifier,
          idTokenExpected: true,
        })
        .catch((error: unknown) => {
          const rejected = rejection(error);
          if (!rejected) discovery.forget();
          throw rejected ?? error;
        });
      const claims = tokens.claims();
      if (!claims || typeof claims.iss !== 'string' || typeof claims.sub !== 'string')
        throw new Error('Invalid identity');
      const name = [claims.name, claims.preferred_username].find(
        (value): value is string =>
          typeof value === 'string' && Boolean(value.trim()) && value.trim().length <= 200,
      );
      return {
        iss: claims.iss,
        sub: claims.sub,
        ...(name ? { displayName: name.trim() } : {}),
        ...(typeof claims.email === 'string'
          ? { email: claims.email, emailVerified: claims.email_verified === true }
          : {}),
      };
    },
  };
}
const identityProvider = createOidcProvider();
function cookie(request: Request, name: string) {
  return request.headers
    .get('cookie')
    ?.split(';')
    .map((v) => v.trim())
    .find((v) => v.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}
function setCookie(name: string, value: string, maxAge: number) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
function withCookies(headers: Record<string, string>, cookies: string[]) {
  const result = new Headers(headers);
  for (const value of cookies) result.append('Set-Cookie', value);
  return result;
}
function response(status: number, message: string, cookies: string[] = []) {
  return new Response(message, {
    status,
    headers: withCookies(
      { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
      cookies,
    ),
  });
}
function expiredSignIn(request: Request, cookies: string[] = []) {
  if (!request.headers.get('accept')?.includes('text/html'))
    return response(400, 'Sign-in expired or could not be verified. Start again.', cookies);
  // Fixed markup keeps callback parameters out of the recovery page and its retry link.
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in again · Acclimate</title>
<style>
:root { color-scheme: light dark; font: 100%/1.5 system-ui, sans-serif; }
main { max-width: 28rem; margin: 15vh auto; padding: 1.5rem; }
h1 { font-size: 1.65rem; line-height: 1.2; }
a { display: inline-block; padding: .65rem 1rem; border-radius: .45rem; background: CanvasText; color: Canvas; font-weight: 600; text-decoration: none; }
a:focus-visible { outline: 3px solid Highlight; outline-offset: 3px; }
</style></head><body><main><h1>Sign in again</h1>
<p>Acclimate could not verify this sign-in attempt. Start a new one to open your workspace.</p>
<a href="/auth/login">Restart sign-in</a></main></body></html>`,
    {
      status: 400,
      headers: withCookies(
        {
          'Cache-Control': 'no-store',
          'Content-Type': 'text/html; charset=utf-8',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        },
        cookies,
      ),
    },
  );
}
function redirect(location: string, cookies: string[]) {
  return new Response(null, {
    status: 303,
    headers: withCookies({ Location: location, 'Cache-Control': 'no-store' }, cookies),
  });
}
function openFlow(env: Environment, sealed?: string): Flow | null {
  const value = unseal(env, FLOW_PURPOSE, sealed) as Partial<Flow> | null;
  return value &&
    typeof value === 'object' &&
    [value.state, value.verifier, value.nonce, value.returnTo].every(
      (text) => typeof text === 'string' && text,
    ) &&
    typeof value.expires === 'number'
    ? (value as Flow)
    : null;
}
function upstreamFailure(message: string, status: number, body: unknown) {
  const detail = (body as { error?: { code?: unknown; requestId?: unknown } } | null)?.error;
  return Object.assign(new Error(message), {
    status,
    code: detail?.code,
    requestId: detail?.requestId,
  });
}
/**
 * A login transaction lives sealed in the browser's flow cookie, so starting a sign-in stores
 * nothing here and unauthenticated requests cannot exhaust sign-in. The cookie binds `state`, the
 * PKCE verifier, the nonce and the return destination to one browser for five minutes.
 *
 * A cookie cannot be consumed, so callbacks this process has handled are remembered until their
 * flow expires and a replay is refused before any exchange. That memory is bounded and drops its
 * oldest entry when full. After a drop or a restart, a replay within the five minutes reaches the
 * provider, whose single-use authorization code refuses it.
 */
export function createIdentityHandler(
  provider: IdentityProvider = identityProvider,
  fetcher: typeof fetch = fetch,
  now = Date.now,
) {
  const consumed = new Map<string, number>();
  return async (request: Request, env: Environment): Promise<Response> => {
    let stage = 'identity.configuration';
    // Once a callback consumes its flow, every response removes the spent cookie.
    const cookies: string[] = [];
    try {
      const config = assertConsoleConfiguration(env);
      let url: URL;
      try {
        url = canonicalRequestUrl(request, env);
      } catch {
        return response(400, 'Invalid request host.');
      }
      const action = url.pathname;
      if (url.origin !== env.CONSOLE_ORIGIN) return response(400, 'Invalid request origin.');
      if (action === '/auth/login' && request.method === 'GET') {
        stage = 'identity.login';
        const destinations = url.searchParams.getAll('returnTo');
        const returnTo = destinations.length
          ? validateReturnDestination(destinations[0])
          : '/';
        if (!returnTo || destinations.length > 1)
          return response(400, 'Invalid sign-in destination.');
        const flow: Flow = {
          state: randomBytes(32).toString('base64url'),
          verifier: oidc.randomPKCECodeVerifier(),
          nonce: oidc.randomNonce(),
          expires: now() + TTL,
          returnTo,
        };
        const location = await provider.authorization(
          env,
          flow.state,
          flow.verifier,
          flow.nonce,
          url.searchParams.get('prompt') === 'login',
        );
        return redirect(location, [
          setCookie(FLOW_COOKIE, seal(env, FLOW_PURPOSE, flow), TTL / 1000),
        ]);
      }
      if (action === '/auth/callback' && request.method === 'GET') {
        stage = 'identity.callback';
        const state = url.searchParams.get('state') || '';
        const flow = openFlow(env, cookie(request, FLOW_COOKIE));
        // Entries are added in expiry order, so the expired ones are at the front.
        for (const [used, expires] of consumed) {
          if (expires > now()) break;
          consumed.delete(used);
        }
        // A cookie from another sign-in in this browser is left in place for its own callback.
        if (!flow || flow.state !== state || flow.expires <= now() || consumed.has(state))
          return expiredSignIn(request);
        // A provider answers with an error or exactly one code. Anything else is not its callback.
        if (!url.searchParams.has('error') && url.searchParams.getAll('code').length !== 1)
          return expiredSignIn(request);
        // Consume before any asynchronous exchange, including failed callbacks.
        if (consumed.size >= MAX_CONSUMED) consumed.delete(consumed.keys().next().value!);
        consumed.set(state, now() + TTL);
        cookies.push(setCookie(FLOW_COOKIE, '', 0));
        let claims: Awaited<ReturnType<IdentityProvider['claims']>>;
        try {
          claims = await provider.claims(env, url, state, flow.verifier, flow.nonce);
        } catch (error) {
          if (!(error instanceof SignInRejected)) throw error;
          // Cancelling at the provider is the person's choice; other answers are worth a line.
          if (error.code !== 'access_denied') reportFailure(error, stage);
          return expiredSignIn(request, cookies);
        }
        if (claims.iss !== env.CONSOLE_OIDC_ISSUER || !claims.sub || claims.sub.length > 512)
          throw new Error('Invalid identity');
        const headers: Record<string, string> = {
          Authorization: `Bearer ${env.CONSOLE_LOGIN_TOKEN}`,
          'Content-Type': 'application/json',
        };
        const prior = cookie(request, SESSION_COOKIE);
        if (prior) headers['X-Acclimate-Session'] = prior;
        stage = 'identity.session';
        const result = await fetcher(`${config.serviceUrl}/v1/auth/sessions`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            issuer: claims.iss,
            subject: claims.sub,
            displayName: claims.displayName,
            ...(claims.email
              ? { email: claims.email, emailVerified: claims.emailVerified === true }
              : {}),
          }),
          signal: AbortSignal.timeout(10_000),
          redirect: 'error',
        });
        if (!result.ok)
          throw upstreamFailure(
            'Session unavailable',
            result.status,
            await result.json().catch(() => null),
          );
        const session = (await result.json()) as Record<string, unknown>;
        const seconds = Math.min(
          28_800,
          Math.floor((Date.parse(String(session.expiresAt)) - now()) / 1000),
        );
        if (
          typeof session.secret !== 'string' ||
          !/^[a-zA-Z0-9_-]{32,256}$/.test(session.secret) ||
          !Number.isFinite(seconds) ||
          seconds <= 0
        )
          throw new Error('Invalid session');
        return redirect(validateReturnDestination(flow.returnTo) ?? '/', [
          setCookie(SESSION_COOKIE, session.secret, seconds),
          ...cookies,
        ]);
      }
      if (action === '/auth/logout' && request.method === 'POST') {
        stage = 'identity.logout';
        if (request.headers.get('origin') !== env.CONSOLE_ORIGIN)
          return response(403, 'Invalid request origin.');
        const secret = cookie(request, SESSION_COOKIE);
        if (secret) {
          const result = await fetcher(`${config.serviceUrl}/v1/auth/session`, {
            method: 'DELETE',
            headers: {
              Authorization: `Bearer ${env.CONSOLE_SERVICE_TOKEN}`,
              'X-Acclimate-Session': secret,
            },
            signal: AbortSignal.timeout(10_000),
            redirect: 'error',
          });
          if (result.status !== 204) {
            const value = await result.json().catch(() => null);
            // Only the dedicated authenticated transport can produce this typed proof.
            if (result.status !== 401 || value?.error?.code !== 'invalid_session') {
              reportFailure(upstreamFailure('Sign-out refused', result.status, value), stage);
              return response(503, 'Could not sign out. Please retry.');
            }
          }
        }
        return redirect('/auth/login?prompt=login', [setCookie(SESSION_COOKIE, '', 0)]);
      }
      return response(405, 'Method unavailable.');
    } catch (error) {
      reportFailure(error, stage);
      return response(
        503,
        'Sign-in could not be completed. Check server configuration or start again.',
        cookies,
      );
    }
  };
}
export const handleIdentity = createIdentityHandler();
