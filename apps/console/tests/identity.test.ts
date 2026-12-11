import { consoleEnvironment, reportedFailures } from './console-fixture';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createIdentityHandler,
  SignInRejected,
  type IdentityProvider,
} from '../src/server/identity';
import { seal } from '../src/server/sealed';
import { signInHref, validateReturnDestination } from '../src/lib/return-destination';

const env = {
  ...consoleEnvironment,
  CONSOLE_ORIGIN: 'https://console.example',
  CONSOLE_OIDC_ISSUER: 'https://identity.example',
  CONSOLE_OIDC_CLIENT_ID: 'console',
  CONSOLE_OIDC_CLIENT_SECRET: 'private-client',
  CONSOLE_LOGIN_TOKEN: 'login-only',
  CONSOLE_SERVICE_TOKEN: 'console-only',
};
function fixture(reject?: Error, session?: () => Response) {
  let state = '';
  let exchanges = 0;
  const calls: { url: string; init?: RequestInit }[] = [];
  const provider: IdentityProvider = {
    async authorization(_env, value, verifier, nonce) {
      state = value;
      assert.ok(verifier);
      assert.ok(nonce);
      return 'https://identity.example/authorize';
    },
    async claims(_env, _url, expected, verifier, nonce) {
      exchanges++;
      assert.equal(expected, state);
      assert.ok(verifier);
      assert.ok(nonce);
      if (reject) throw reject;
      return { iss: env.CONSOLE_OIDC_ISSUER, sub: 'person' };
    },
  };
  const handler = createIdentityHandler(provider, (async (url, init) => {
    calls.push({ url: String(url), init });
    if (init?.method === 'DELETE') return new Response(null, { status: 204 });
    if (session) return session();
    return new Response(
      JSON.stringify({
        sessionId: 'id',
        userId: 'user',
        secret: 'a'.repeat(64),
        expiresAt: new Date(Date.now() + 36_000_000).toISOString(),
      }),
    );
  }) as typeof fetch);
  return { handler, calls, state: () => state, exchanges: () => exchanges };
}
async function start(f: ReturnType<typeof fixture>, returnTo?: string) {
  const query = returnTo === undefined ? '' : `?${new URLSearchParams({ returnTo })}`;
  const login = await f.handler(new Request(`https://console.example/auth/login${query}`), env);
  assert.equal(login.status, 303);
  assert.equal(login.headers.get('cache-control'), 'no-store');
  const binding = login.headers.get('set-cookie')!.split(';')[0];
  assert.match(login.headers.get('set-cookie')!, /HttpOnly; Secure; SameSite=Lax; Max-Age=300/);
  return new Request(`https://console.example/auth/callback?state=${f.state()}&code=code`, {
    headers: { cookie: binding },
  });
}
test('missing and obsolete configuration fails closed', async () => {
  const f = fixture();
  assert.equal(
    (await f.handler(new Request('https://console.example/auth/login'), {})).status,
    503,
  );
  assert.equal(
    (await f.handler(new Request('https://console.example/auth/login'), { CONSOLE_MODE: 'hosted' }))
      .status,
    503,
  );
});
test('validated callback creates session with separate login token, secure bounded cookie, no browser tokens and rejects replay', async () => {
  const f = fixture();
  const initial = await start(f);
  const request = new Request(initial, {
    headers: { cookie: `${initial.headers.get('cookie')}; acclimate_session=stale-session` },
  });
  const result = await f.handler(request, env);
  assert.equal(result.status, 303);
  assert.equal(result.headers.get('location'), '/');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.match(
    result.headers.get('set-cookie')!,
    /acclimate_session=a+; Path=\/; HttpOnly; Secure; SameSite=Lax; Max-Age=28800/,
  );
  assert.equal(new Headers(f.calls[0].init?.headers).get('authorization'), 'Bearer login-only');
  assert.equal(new Headers(f.calls[0].init?.headers).get('x-acclimate-session'), 'stale-session');
  assert.deepEqual(JSON.parse(String(f.calls[0].init?.body)), {
    issuer: env.CONSOLE_OIDC_ISSUER,
    subject: 'person',
  });
  assert.equal(await result.text(), '');
  assert.equal((await f.handler(request, env)).status, 400);
  assert.equal(f.exchanges(), 1);
});
test('sign-in preserves a scoped destination with search and fragment only from its sealed transaction', async () => {
  const f = fixture();
  const returnTo = '/w/shared-workspace/content?skill=review%20guide&tab=versions#current';
  const callback = await start(f, returnTo);
  const tampered = new URL(callback.url);
  tampered.searchParams.set('returnTo', 'https://attacker.example/');
  const result = await f.handler(new Request(tampered, callback), env);
  assert.equal(result.status, 303);
  assert.equal(result.headers.get('location'), returnTo);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(f.calls.length, 1);
  assert.equal((await f.handler(callback, env)).status, 400);
});
test('callback returnTo cannot override the default destination', async () => {
  const f = fixture();
  const callback = await start(f);
  const url = new URL(callback.url);
  url.searchParams.set('returnTo', '/w/untrusted/content');
  const result = await f.handler(new Request(url, callback), env);
  assert.equal(result.headers.get('location'), '/');
});
test('unsafe, malformed, oversized, and auth-loop destinations fail before authorization', async () => {
  const destinations = [
    '',
    'https://attacker.example/',
    'https://console.example/w/shared/content',
    '//attacker.example/path',
    '/\\attacker.example/path',
    '/%2fattacker.example/path',
    '/%5cattacker.example/path',
    '/w/shared\ncontent',
    '/w/shared?query=%0d%0aLocation:https://attacker.example',
    '/w/shared?query=%00',
    '/w/shared?query=%7f',
    '/w/shared?query=%C2%85',
    '/w/%',
    '/w/%GG',
    '/w/%FF',
    '/auth',
    '/auth/login',
    '/auth/callback?state=other',
    '/auth/logout',
    '/w/../auth/login',
    '/w/%2e%2e/auth/login',
    '/%61uth/login',
    '/%2561uth/login',
    '/auth%2flogin',
    '/w/%2e%2e%2fauth/login',
    '/w/' + 'a'.repeat(2048),
  ];
  for (const returnTo of destinations) {
    const f = fixture();
    const result = await f.handler(
      new Request(`https://console.example/auth/login?${new URLSearchParams({ returnTo })}`),
      env,
    );
    assert.equal(result.status, 400, JSON.stringify(returnTo));
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal(result.headers.has('set-cookie'), false);
    assert.equal(f.state(), '');
    assert.equal(f.exchanges(), 0);
    assert.equal(f.calls.length, 0);
  }
  const f = fixture();
  const duplicate = await f.handler(
    new Request('https://console.example/auth/login?returnTo=/setup&returnTo=/w/shared/content'),
    env,
  );
  assert.equal(duplicate.status, 400);
  assert.equal(f.state(), '');
});
test('browser-safe sign-in links validate and encode the complete relative destination', () => {
  const destination = '/w/shared/content?filter=auth%2Flogin#details';
  assert.equal(validateReturnDestination(destination), destination);
  assert.equal(
    new URL(signInHref(destination), env.CONSOLE_ORIGIN).searchParams.get('returnTo'),
    destination,
  );
  assert.equal(signInHref(), '/auth/login');
  assert.equal(signInHref('//attacker.example'), '/auth/login');
  assert.equal(signInHref('/auth/login'), '/auth/login');
  assert.equal(validateReturnDestination('/w/a/../shared/content'), '/w/shared/content');
});
test('cancelling at the provider consumes the flow and offers a new sign-in, not a server fault', async () => {
  reportedFailures.length = 0;
  const f = fixture(new SignInRejected('access_denied'));
  const started = await start(f);
  const request = new Request(
    `https://console.example/auth/callback?state=${f.state()}&error=access_denied&error_description=private-canary`,
    { headers: { cookie: started.headers.get('cookie')!, Accept: 'text/html' } },
  );
  const result = await f.handler(request, env);
  assert.equal(result.status, 400);
  assert.match(result.headers.get('content-type')!, /text\/html/);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  // The spent flow cookie is removed and no session cookie is issued.
  assert.deepEqual(result.headers.getSetCookie(), [
    'acclimate_oidc_flow=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0',
  ]);
  const html = await result.text();
  assert.match(html, /Sign in again/);
  assert.match(html, /href="\/auth\/login"/);
  assert.doesNotMatch(html, /private-canary|access_denied/);
  assert.equal((await f.handler(request, env)).status, 400);
  assert.equal(f.exchanges(), 1);
  assert.equal(f.calls.length, 0);
  // A person's own choice is not a failure.
  assert.deepEqual(reportedFailures, []);
});
test('a spent code or another provider answer is a retryable sign-in and is reported', async () => {
  for (const code of ['invalid_grant', 'server_error']) {
    reportedFailures.length = 0;
    const f = fixture(new SignInRejected(code));
    const result = await f.handler(await start(f), env);
    assert.equal(result.status, 400);
    assert.equal(await result.text(), 'Sign-in expired or could not be verified. Start again.');
    assert.equal(f.calls.length, 0);
    assert.deepEqual(reportedFailures, [
      `console_failure context=identity.callback name=SignInRejected code=${code}`,
    ]);
  }
});
test('a provider or configuration fault stays a 503, discloses nothing and is reported', async () => {
  reportedFailures.length = 0;
  const f = fixture(
    new TypeError('fetch failed for https://identity.example/token with bad token secret'),
  );
  const request = await start(f);
  const result = await f.handler(request, env);
  assert.equal(result.status, 503);
  assert.match(result.headers.get('set-cookie')!, /^acclimate_oidc_flow=; .*Max-Age=0$/);
  assert.doesNotMatch(await result.text(), /secret|identity\.example/);
  assert.equal((await f.handler(request, env)).status, 400);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(reportedFailures, ['console_failure context=identity.callback name=TypeError']);

  reportedFailures.length = 0;
  const refused = fixture(undefined, () =>
    Response.json(
      { error: { code: 'unavailable', message: 'private', requestId: 'req-42' } },
      { status: 503 },
    ),
  );
  assert.equal((await refused.handler(await start(refused), env)).status, 503);
  assert.deepEqual(reportedFailures, [
    'console_failure context=identity.session name=Error code=unavailable status=503 request_id=req-42',
  ]);

  reportedFailures.length = 0;
  const unreachable = createIdentityHandler({
    authorization: async () => {
      throw new TypeError('fetch failed');
    },
    claims: async () => {
      throw Error('unused');
    },
  });
  const login = await unreachable(new Request('https://console.example/auth/login'), env);
  assert.equal(login.status, 503);
  assert.equal(login.headers.has('set-cookie'), false);
  assert.deepEqual(reportedFailures, ['console_failure context=identity.login name=TypeError']);

  reportedFailures.length = 0;
  assert.equal(
    (await f.handler(new Request('https://console.example/auth/login'), {})).status,
    503,
  );
  assert.deepEqual(reportedFailures, [
    'console_failure context=identity.configuration name=ConsoleConfigurationError code=CONSOLE_ORIGIN',
  ]);
});
test('unauthenticated sign-in starts cannot lock out sign-in', async () => {
  let state = '';
  const handler = createIdentityHandler(
    {
      authorization: async (_env, value) => {
        state = value;
        return 'https://identity.example/authorize';
      },
      claims: async () => ({ iss: env.CONSOLE_OIDC_ISSUER, sub: 'person' }),
    },
    (async () =>
      Response.json({
        secret: 'a'.repeat(64),
        expiresAt: new Date(Date.now() + 36_000_000).toISOString(),
      })) as typeof fetch,
  );
  const begin = async (query = '') => {
    const login = await handler(new Request(`https://console.example/auth/login${query}`), env);
    assert.equal(login.status, 303);
    return new Request(`https://console.example/auth/callback?state=${state}&code=code`, {
      headers: { cookie: login.headers.get('set-cookie')!.split(';')[0] },
    });
  };
  // A person starts signing in, then anonymous starts arrive faster than the old 1000-flow table
  // could expire them. Every start still redirects and the person's callback still completes.
  const callback = await begin('?returnTo=/w/shared/content');
  for (let i = 0; i < 1500; i++) await begin();
  const result = await handler(callback, env);
  assert.equal(result.status, 303);
  assert.equal(result.headers.get('location'), '/w/shared/content');
  // A sign-in started after the flood completes too.
  assert.equal((await handler(await begin(), env)).status, 303);
});
test('the flow cookie is sealed, bound to its state and its key, and bounded in size', async () => {
  const f = fixture();
  const returnTo = '/w/' + 'a'.repeat(2045);
  const login = await f.handler(
    new Request(`https://console.example/auth/login?${new URLSearchParams({ returnTo })}`),
    env,
  );
  const header = login.headers.get('set-cookie')!;
  assert.ok(header.length < 4096, `cookie is ${header.length} bytes`);
  const pair = header.split(';')[0];
  const sealed = pair.slice('acclimate_oidc_flow='.length);
  const plain = Buffer.from(sealed, 'base64url').toString('latin1');
  assert.equal(plain.includes(f.state()), false);
  assert.equal(plain.includes('aaaa'), false);
  const callback = (cookie: string, state = f.state(), environment = env) =>
    f.handler(
      new Request(`https://console.example/auth/callback?state=${state}&code=code`, {
        headers: { cookie },
      }),
      environment,
    );
  const flipped = sealed.slice(0, -2) + (sealed.endsWith('AA') ? 'BB' : 'AA');
  assert.equal((await callback(`acclimate_oidc_flow=${flipped}`)).status, 400);
  assert.equal((await callback(pair, 'another-state')).status, 400);
  // A cookie sealed for another purpose under the same key, or under another key, does not open.
  // The value is a complete flow for this callback, so only its purpose can refuse it.
  const foreign = seal(env, 'acclimate-selection', {
    state: f.state(),
    verifier: 'verifier',
    nonce: 'nonce',
    expires: Number.MAX_SAFE_INTEGER,
    returnTo: '/',
  });
  assert.equal((await callback(`acclimate_oidc_flow=${foreign}`)).status, 400);
  assert.equal(
    (await callback(pair, f.state(), { ...env, CONSOLE_SERVICE_TOKEN: 'rotated-token' })).status,
    400,
  );
  assert.equal(f.exchanges(), 0);
  // None of those refusals consumed the flow or removed its cookie: the real callback completes.
  const result = await callback(pair);
  assert.equal(result.status, 303);
  assert.equal(result.headers.get('location'), returnTo);
  // A destination that percent-encoding lengthens past the bound is refused before authorization.
  assert.equal(validateReturnDestination('/w/a?q=' + 'é'.repeat(400)), null);
  assert.equal(validateReturnDestination('/w/a?q=' + 'é'.repeat(300))?.length, 1807);
});
test('a callback without exactly one code is refused before any exchange and keeps the flow', async () => {
  reportedFailures.length = 0;
  const f = fixture();
  const valid = await start(f);
  const cookie = valid.headers.get('cookie')!;
  for (const query of [`state=${f.state()}`, `state=${f.state()}&code=a&code=b`]) {
    const result = await f.handler(
      new Request(`https://console.example/auth/callback?${query}`, { headers: { cookie } }),
      env,
    );
    assert.equal(result.status, 400);
    assert.equal(result.headers.get('set-cookie'), null);
  }
  assert.equal(f.exchanges(), 0);
  assert.deepEqual(reportedFailures, []);
  // The flow was not consumed, so the provider's real callback still completes.
  assert.equal((await f.handler(valid, env)).status, 303);
  assert.equal(f.exchanges(), 1);
});
test('a second sign-in in the same browser replaces the first without being disturbed by it', async () => {
  const f = fixture();
  await start(f);
  const firstState = f.state();
  const second = await start(f);
  // The first tab returns carrying the second tab's cookie.
  const stale = await f.handler(
    new Request(`https://console.example/auth/callback?state=${firstState}&code=code`, {
      headers: { cookie: second.headers.get('cookie')! },
    }),
    env,
  );
  assert.equal(stale.status, 400);
  assert.equal(stale.headers.has('set-cookie'), false);
  assert.equal(f.exchanges(), 0);
  assert.equal((await f.handler(second, env)).status, 303);
});
test('replay memory is bounded: a flood of callbacks never refuses sign-in and falls back to the single-use code', async () => {
  const f = fixture();
  const first = await start(f);
  assert.equal((await f.handler(first, env)).status, 303);
  assert.equal((await f.handler(first, env)).status, 400);
  assert.equal(f.exchanges(), 1);
  for (let i = 0; i < 10_000; i++)
    assert.equal((await f.handler(await start(f), env)).status, 303, `sign-in ${i}`);
  assert.equal(f.exchanges(), 10_001);
  // The first flow's entry was dropped to stay bounded, so its replay reaches the provider,
  // whose single-use authorization code is the remaining defence until the flow expires.
  await f.handler(first, env);
  assert.equal(f.exchanges(), 10_002);
});
test('replay memory forgets a flow once it has expired', async () => {
  let clock = 0;
  let state = '';
  let exchanges = 0;
  const handler = createIdentityHandler(
    {
      authorization: async (_env, value) => {
        state = value;
        return 'https://identity.example';
      },
      claims: async () => {
        exchanges++;
        throw new SignInRejected('access_denied');
      },
    },
    fetch,
    () => clock,
  );
  const login = await handler(new Request('https://console.example/auth/login'), env);
  const callback = () =>
    handler(
      new Request(`https://console.example/auth/callback?state=${state}&code=code`, {
        headers: { cookie: login.headers.get('set-cookie')! },
      }),
      env,
    );
  clock = 299_999;
  assert.equal((await callback()).status, 400);
  assert.equal(exchanges, 1);
  // Both the remembered callback and the sealed expiry refuse the replay without an exchange.
  assert.equal((await callback()).status, 400);
  clock = 600_000;
  assert.equal((await callback()).status, 400);
  assert.equal(exchanges, 1);
});
test('expired browser sign-in offers a clean retry without reflecting callback details', async () => {
  const f = fixture();
  const result = await f.handler(
    new Request('https://console.example/auth/callback?code=private-canary', {
      headers: { Accept: 'text/html' },
    }),
    env,
  );
  assert.equal(result.status, 400);
  assert.equal(result.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  const html = await result.text();
  assert.match(html, /href="\/auth\/login"/);
  assert.doesNotMatch(html, /private-canary/);
  assert.equal(f.exchanges(), 0);
});
test('callback browser binding and expired state are enforced', async () => {
  const f = fixture();
  await start(f);
  assert.equal(
    (await f.handler(new Request(`https://console.example/auth/callback?state=${f.state()}`), env))
      .status,
    400,
  );
  assert.equal(f.exchanges(), 0);
  let clock = 0;
  let expiredState = '';
  const expiry = createIdentityHandler(
    {
      authorization: async (_env, state) => {
        expiredState = state;
        return 'https://identity.example';
      },
      claims: async () => {
        throw Error('must not exchange');
      },
    },
    fetch,
    () => clock,
  );
  const login = await expiry(new Request('https://console.example/auth/login'), env);
  clock = 300001;
  assert.equal(
    (
      await expiry(
        new Request(`https://console.example/auth/callback?state=${expiredState}`, {
          headers: { cookie: login.headers.get('set-cookie')! },
        }),
        env,
      )
    ).status,
    400,
  );
});
test('logout requires POST and same origin, revokes using console transport and session', async () => {
  const f = fixture();
  assert.equal(
    (await f.handler(new Request('https://console.example/auth/logout'), env)).status,
    405,
  );
  assert.equal(
    (await f.handler(new Request('https://console.example/auth/logout', { method: 'POST' }), env))
      .status,
    403,
  );
  const result = await f.handler(
    new Request('https://console.example/auth/logout', {
      method: 'POST',
      headers: { origin: env.CONSOLE_ORIGIN, cookie: 'acclimate_session=browser-session' },
    }),
    env,
  );
  assert.equal(result.status, 303);
  assert.equal(f.calls[0].init?.method, 'DELETE');
  assert.equal(result.headers.get('location'), '/auth/login?prompt=login');
  assert.equal(new Headers(f.calls[0].init?.headers).get('authorization'), 'Bearer console-only');
  assert.equal(new Headers(f.calls[0].init?.headers).get('x-acclimate-session'), 'browser-session');
  assert.match(result.headers.get('set-cookie')!, /Max-Age=0/);
});
test('uncommitted success and generic service errors keep logout cookie', async () => {
  for (const status of [200, 202, 500, 401, 404]) {
    const handler = createIdentityHandler(
      undefined,
      (async () => new Response(null, { status })) as typeof fetch,
    );
    const result = await handler(
      new Request('https://console.example/auth/logout', {
        method: 'POST',
        headers: { origin: env.CONSOLE_ORIGIN, cookie: 'acclimate_session=browser-session' },
      }),
      env,
    );
    assert.equal(result.status, 503);
    assert.equal(result.headers.has('set-cookie'), false);
  }
});

test('typed invalid session clears stale cookie after dedicated transport response', async () => {
  const handler = createIdentityHandler(undefined, (async () =>
    Response.json({ error: { code: 'invalid_session' } }, { status: 401 })) as typeof fetch);
  const result = await handler(
    new Request('https://console.example/auth/logout', {
      method: 'POST',
      headers: { origin: env.CONSOLE_ORIGIN, cookie: 'acclimate_session=stale' },
    }),
    env,
  );
  assert.equal(result.status, 303);
  assert.match(result.headers.get('set-cookie')!, /Max-Age=0/);
});

test('maintained OIDC SDK rejects invalid token and mismatched state before identity is accepted', async () => {
  const oidc = await import('openid-client');
  const { createOidcProvider } = await import('../src/server/identity');
  const config = new oidc.Configuration(
    {
      issuer: env.CONSOLE_OIDC_ISSUER,
      authorization_endpoint: `${env.CONSOLE_OIDC_ISSUER}/authorize`,
      token_endpoint: `${env.CONSOLE_OIDC_ISSUER}/token`,
      jwks_uri: `${env.CONSOLE_OIDC_ISSUER}/jwks`,
    },
    env.CONSOLE_OIDC_CLIENT_ID,
    env.CONSOLE_OIDC_CLIENT_SECRET,
  );
  let tokenCalls = 0;
  config[oidc.customFetch] = async () => {
    tokenCalls++;
    return new Response(
      JSON.stringify({
        access_token: 'private-access',
        token_type: 'Bearer',
        id_token: 'invalid.jwt.signature',
      }),
      { headers: { 'Content-Type': 'application/json' } },
    );
  };
  const provider = createOidcProvider(async () => config);
  await assert.rejects(
    provider.claims(
      env,
      new URL(`${env.CONSOLE_ORIGIN}/auth/callback?state=wrong&code=code`),
      'expected',
      'verifier',
      'nonce',
    ),
  );
  assert.equal(tokenCalls, 0);
  await assert.rejects(
    provider.claims(
      env,
      new URL(`${env.CONSOLE_ORIGIN}/auth/callback?state=expected&code=code`),
      'expected',
      'verifier',
      'nonce',
    ),
  );
  assert.equal(tokenCalls, 1);
});

test('logout sign-in requests credentials while normal sign-in preserves provider SSO', async () => {
  const oidc = await import('openid-client');
  const { createOidcProvider } = await import('../src/server/identity');
  const config = new oidc.Configuration(
    {
      issuer: env.CONSOLE_OIDC_ISSUER,
      authorization_endpoint: `${env.CONSOLE_OIDC_ISSUER}/authorize`,
    },
    env.CONSOLE_OIDC_CLIENT_ID,
    env.CONSOLE_OIDC_CLIENT_SECRET,
  );
  const provider = createOidcProvider(async () => config);
  const standard = new URL(await provider.authorization(env, 'state', 'verifier', 'nonce'));
  const afterLogout = new URL(
    await provider.authorization(env, 'state', 'verifier', 'nonce', true),
  );
  assert.equal(standard.searchParams.get('prompt'), null);
  assert.equal(afterLogout.searchParams.get('prompt'), 'login');
  assert.equal(afterLogout.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(afterLogout.searchParams.get('redirect_uri'), env.CONSOLE_ORIGIN + '/auth/callback');
});

test('provider discovery is fetched once, refreshed when stale or changed, and retried after a failure', async () => {
  const oidc = await import('openid-client');
  const { createOidcProvider } = await import('../src/server/identity');
  const config = new oidc.Configuration(
    {
      issuer: env.CONSOLE_OIDC_ISSUER,
      authorization_endpoint: `${env.CONSOLE_OIDC_ISSUER}/authorize`,
      token_endpoint: `${env.CONSOLE_OIDC_ISSUER}/token`,
    },
    env.CONSOLE_OIDC_CLIENT_ID,
    env.CONSOLE_OIDC_CLIENT_SECRET,
  );
  let tokenResponse = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
  config[oidc.customFetch] = async () => tokenResponse();
  let discoveries = 0;
  let unreachable = false;
  let clock = 0;
  const provider = createOidcProvider(
    async () => {
      discoveries++;
      if (unreachable) throw new TypeError('fetch failed');
      return config;
    },
    () => clock,
  );
  const authorize = () => provider.authorization(env, 'state', 'verifier', 'nonce');
  const exchange = (query: string) =>
    provider.claims(
      env,
      new URL(`${env.CONSOLE_ORIGIN}/auth/callback?state=state&${query}`),
      'state',
      'verifier',
      'nonce',
    );
  // One sign-in is an authorization and a code exchange; anonymous starts add nothing.
  await Promise.all([authorize(), authorize(), authorize()]);
  await assert.rejects(exchange('code=spent'), (error: unknown) => {
    assert.ok(error instanceof SignInRejected);
    assert.equal(error.code, 'invalid_grant');
    return true;
  });
  // A provider-reported error never reaches the token endpoint; an unknown code is not echoed.
  let exchanges = 0;
  tokenResponse = () => {
    exchanges++;
    return Response.json({ error: 'invalid_client' }, { status: 400 });
  };
  for (const [reported, code] of [
    ['access_denied', 'access_denied'],
    ['console_failure context=forged', 'provider_error'],
  ])
    await assert.rejects(
      exchange(new URLSearchParams({ error: reported }).toString()),
      (error: unknown) => error instanceof SignInRejected && error.code === code,
    );
  assert.equal(exchanges, 0);
  assert.equal(discoveries, 1);

  // A refused client is a configuration fault. Metadata fetched within the last minute is kept,
  // so failed callbacks cannot force a discovery each. Older metadata is dropped.
  const refused = () =>
    assert.rejects(exchange('code=code'), (error: unknown) => {
      assert.equal(error instanceof SignInRejected, false);
      return true;
    });
  await refused();
  assert.equal(exchanges, 1);
  await authorize();
  assert.equal(discoveries, 1);
  clock = 60_000;
  await refused();
  await authorize();
  assert.equal(discoveries, 2);

  // The metadata is refreshed after fifteen minutes, and when the provider settings change.
  clock = 60_000 + 899_999;
  await authorize();
  assert.equal(discoveries, 2);
  clock = 60_000 + 900_000;
  await authorize();
  assert.equal(discoveries, 3);
  await provider.authorization(
    { ...env, CONSOLE_OIDC_CLIENT_SECRET: 'rotated' },
    'state',
    'verifier',
    'nonce',
  );
  assert.equal(discoveries, 4);

  // A failed discovery is not remembered.
  clock = 2_000_000;
  unreachable = true;
  await assert.rejects(authorize(), /fetch failed/);
  await assert.rejects(authorize(), /fetch failed/);
  assert.equal(discoveries, 6);
  unreachable = false;
  await authorize();
  await authorize();
  assert.equal(discoveries, 7);
});
