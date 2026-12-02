import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

process.env.OAUTH_ISSUER = 'https://mcp.netlify.example.com';
process.env.NTL_AUTH_CLIENT_ID = 'test-ntl-client';
process.env.JWE_SECRET = 'b'.repeat(32);

const {
  handleAuthStart,
  handleClientRegistration,
  handleClientSideAuthExchange,
  handleCodeExchange,
  handleServerSideAuthRedirect,
} = await import('./auth-flow.ts');
const { createJWE, decryptJWE } = await import('./utils.ts');
const { signInitState } = await import('./init-state.ts');
const { staticClients } = await import('./oauth-clients.ts');
const { getNetlifyAccessToken, NetlifyUnauthError } = await import('../../../src/utils/api-networking.ts');
const { handleProxy } = await import('../../edge-functions/proxy.ts');

const ISSUER = 'https://mcp.netlify.example.com';
const CLIENT_REDIRECT = 'https://client.example.com/callback';
const ATTACKER_REDIRECT = 'https://attacker.example/callback';
const UNKNOWN_CLIENT_ID = '04h21HFUowLQH3kYrlddRyUzMGvIGB7ev3AYhbIhOeY';
const VERIFIER = 'verifier-'.padEnd(64, 'x');
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

// server-redirect looks up the user for log attribution; keep that offline.
const origFetch = globalThis.fetch;
const origWarn = console.warn;
const origError = console.error;
before(() => {
  globalThis.fetch = (async () => new Response('{}', { status: 401 })) as typeof fetch;
  console.warn = () => {};
  console.error = () => {};
});
after(() => {
  globalThis.fetch = origFetch;
  console.warn = origWarn;
  console.error = origError;
});

async function registerClient(redirectUri: string): Promise<string> {
  const res = await handleClientRegistration(new Request(`${ISSUER}/oauth-server/reg`, {
    method: 'POST',
    body: JSON.stringify({ client_name: 'Test client', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'] }),
  }), ['offline_access']);
  return JSON.parse(res.body as string).client_id;
}

function authorizeRaw(clientId: string, redirectUri: string) {
  const url = new URL(`${ISSUER}/oauth-server/auth`);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    state: 'client-state',
    scope: 'offline_access',
  }).toString();
  return handleAuthStart(new Request(url));
}

/** Runs /authorize and returns the state it hands to app.netlify.com. */
async function authorize(clientId: string, redirectUri: string): Promise<string> {
  const res = await authorizeRaw(clientId, redirectUri);
  assert.equal(res.statusCode, 302);
  const location = new URL(res.headers!.Location as string);
  assert.equal(location.origin, 'https://app.netlify.com');
  return location.searchParams.get('state') as string;
}

/** Posts the upstream token the way the client-redirect page does. */
function serverRedirect(initState: string) {
  return handleServerSideAuthRedirect(new Request(`${ISSUER}/oauth-server/server-redirect`, {
    method: 'POST',
    body: new URLSearchParams({ access_token: 'nfp_upstream_token', state: initState }),
  }));
}

/** Reads a JWS payload the way Netlify's consent screen does: no key. */
function readPayload(jws: string): Record<string, any> {
  return JSON.parse(Buffer.from(jws.split('.')[1], 'base64url').toString('utf8'));
}

async function exchange(code: string, clientId: string, redirectUri = CLIENT_REDIRECT) {
  const res = await handleCodeExchange(new Request(`${ISSUER}/oauth-server/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirectUri, code_verifier: VERIFIER }),
  }));
  return { status: res.statusCode, json: JSON.parse(res.body as string) };
}

async function refresh(refreshToken: string) {
  const res = await handleCodeExchange(new Request(`${ISSUER}/oauth-server/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
  }));
  return { status: res.statusCode, json: JSON.parse(res.body as string) };
}

async function signIn() {
  const clientId = await registerClient(CLIENT_REDIRECT);
  const initState = await authorize(clientId, CLIENT_REDIRECT);
  const res = await serverRedirect(initState);
  assert.equal(res.statusCode, 303);
  const code = new URL(res.headers!.Location as string).searchParams.get('code') as string;
  const tokens = await exchange(code, clientId);
  assert.equal(tokens.status, 200);
  return { clientId, code, accessToken: tokens.json.access_token, refreshToken: tokens.json.refresh_token };
}

const bearer = (token: string) => new Request(`${ISSUER}/mcp`, { headers: { Authorization: `Bearer ${token}` } });
const proxyCall = (token: string) => handleProxy(
  new Request(`${ISSUER}/proxy/${token}/api/v1/deploys/abc`, { method: 'GET' }),
  token,
);

test('authorize hands Netlify a signed state whose payload shows the redirect without a key', async () => {
  const clientId = await registerClient(CLIENT_REDIRECT);
  const initState = await authorize(clientId, CLIENT_REDIRECT);

  assert.equal(initState.split('.').length, 3, 'compact JWS');
  const payload = readPayload(initState);
  assert.equal(payload.v, 1);
  assert.equal(payload.redirect_uri, CLIENT_REDIRECT);
  assert.equal(new URL(payload.redirect_uri).origin, 'https://client.example.com');
});

test('server-redirect sends the code to the redirect in the signed state', async () => {
  const clientId = await registerClient(CLIENT_REDIRECT);
  const res = await serverRedirect(await authorize(clientId, CLIENT_REDIRECT));

  assert.equal(res.statusCode, 303);
  const location = new URL(res.headers!.Location as string);
  assert.equal(`${location.origin}${location.pathname}`, CLIENT_REDIRECT);
  assert.equal(location.searchParams.get('state'), 'client-state');
  assert.ok(location.searchParams.get('code'));
});

test('server-redirect refuses the upstream token in the query string', async () => {
  const clientId = await registerClient(CLIENT_REDIRECT);
  const url = new URL(`${ISSUER}/oauth-server/server-redirect`);
  url.searchParams.set('token', 'nfp_upstream_token');
  url.searchParams.set('init-state', await authorize(clientId, CLIENT_REDIRECT));

  const res = await handleServerSideAuthRedirect(new Request(url));

  assert.equal(res.statusCode, 405);
  assert.equal(res.headers!.Allow, 'POST');
  assert.equal(res.headers!.Location, undefined);
});

test('server-redirect refuses a cross-site POST', async () => {
  const clientId = await registerClient(CLIENT_REDIRECT);
  const initState = await authorize(clientId, CLIENT_REDIRECT);

  for (const fetchSite of ['cross-site', 'same-site', 'none']) {
    const res = await handleServerSideAuthRedirect(new Request(`${ISSUER}/oauth-server/server-redirect`, {
      method: 'POST',
      headers: { 'Sec-Fetch-Site': fetchSite },
      body: new URLSearchParams({ access_token: 'nfp_upstream_token', state: initState }),
    }));
    assert.equal(res.statusCode, 403, fetchSite);
    assert.equal(res.headers!.Location, undefined);
  }
});

test('server-redirect accepts a same-origin POST', async () => {
  const clientId = await registerClient(CLIENT_REDIRECT);
  const res = await handleServerSideAuthRedirect(new Request(`${ISSUER}/oauth-server/server-redirect`, {
    method: 'POST',
    headers: { 'Sec-Fetch-Site': 'same-origin' },
    body: new URLSearchParams({ access_token: 'nfp_upstream_token', state: await authorize(clientId, CLIENT_REDIRECT) }),
  }));
  assert.equal(res.statusCode, 303);
});

test('client-redirect posts the upstream token instead of putting it in a URL', async () => {
  const res = await handleClientSideAuthExchange();
  const html = res.body as string;

  assert.match(html, /POST/);
  assert.match(html, /\/oauth-server\/server-redirect/);
  assert.doesNotMatch(html, /server-redirect\?/);
  assert.doesNotMatch(html, /location\.href\s*=/);
});

test('server-redirect refuses the old unsigned base64 state', async () => {
  // A state built by hand rather than issued by /authorize, naming a
  // registered client's redirect.
  const attackerClientId = await registerClient(ATTACKER_REDIRECT);
  const forged = Buffer.from(JSON.stringify({
    response_type: 'code',
    client_id: attackerClientId,
    redirect_uri: ATTACKER_REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
  })).toString('base64');

  const res = await serverRedirect(forged);
  assert.equal(res.statusCode, 400);
  assert.equal(res.headers!.Location, undefined);
});

test('server-redirect refuses a signed state whose redirect was swapped', async () => {
  const clientId = await registerClient(CLIENT_REDIRECT);
  const initState = await authorize(clientId, CLIENT_REDIRECT);
  const [header, , signature] = initState.split('.');
  const edited = Buffer.from(JSON.stringify({ ...readPayload(initState), redirect_uri: ATTACKER_REDIRECT })).toString('base64url');

  const res = await serverRedirect(`${header}.${edited}.${signature}`);
  assert.equal(res.statusCode, 400);
  assert.equal(res.headers!.Location, undefined);
});

test('server-redirect refuses a state signed with a different key', async () => {
  const { SignJWT } = await import('jose');
  const clientId = await registerClient(CLIENT_REDIRECT);
  const payload = readPayload(await authorize(clientId, CLIENT_REDIRECT));
  const foreign = await new SignJWT({ ...payload, redirect_uri: ATTACKER_REDIRECT })
    .setProtectedHeader({ alg: 'HS256', typ: 'mcp-init-state+jwt' })
    .sign(new TextEncoder().encode('c'.repeat(32)));

  const res = await serverRedirect(foreign);
  assert.equal(res.statusCode, 400);
});

test('issued tokens are typed', async () => {
  const { code, accessToken, refreshToken } = await signIn();
  assert.equal((await decryptJWE(code)).typ, 'code');
  assert.equal((await decryptJWE(accessToken)).typ, 'access');
  const refreshPayload = await decryptJWE(refreshToken);
  assert.equal(refreshPayload.typ, 'refresh');
  assert.equal(refreshPayload.type, 'refresh', 'legacy marker kept for rollback');
});

test('/mcp accepts an access token but not a code, refresh or proxy token', async () => {
  const { code, accessToken, refreshToken } = await signIn();
  const proxyToken = await createJWE({ typ: 'proxy', accessToken: 'nfp_upstream_token', apisAllowed: [] });

  assert.equal(await getNetlifyAccessToken(bearer(accessToken)), 'nfp_upstream_token');
  for (const token of [code, refreshToken, proxyToken]) {
    await assert.rejects(getNetlifyAccessToken(bearer(token)), NetlifyUnauthError);
  }
});

test('/proxy accepts a proxy token but not an access token', async () => {
  const { accessToken } = await signIn();
  const proxyToken = await createJWE({
    typ: 'proxy',
    accessToken: 'nfp_upstream_token',
    apisAllowed: [{ path: '/api/v1/deploys/:deploy_id', method: 'GET' }],
  });

  globalThis.fetch = (async () => new Response('ok')) as typeof fetch;
  try {
    assert.equal((await proxyCall(proxyToken)).status, 200);
    assert.equal((await proxyCall(accessToken)).status, 401);
  } finally {
    globalThis.fetch = (async () => new Response('{}', { status: 401 })) as typeof fetch;
  }
});

test('/token takes codes and refresh tokens only where each belongs', async () => {
  const { clientId, code, accessToken, refreshToken } = await signIn();

  assert.equal((await exchange(accessToken, clientId)).status, 400, 'access token as code');
  assert.equal((await exchange(refreshToken, clientId)).status, 400, 'refresh token as code');
  assert.equal((await refresh(code)).status, 400, 'code as refresh token');
  assert.equal((await refresh(accessToken)).status, 400, 'access token as refresh token');

  const refreshed = await refresh(refreshToken);
  assert.equal(refreshed.status, 200);
  assert.equal((await decryptJWE(refreshed.json.access_token)).typ, 'access');
  assert.equal((await decryptJWE(refreshed.json.refresh_token)).typ, 'refresh');
});

test('untyped tokens from before this change keep working where they did', async () => {
  const legacyAccess = await createJWE({ accessToken: 'nfp_legacy' }, '48h');
  const legacyRefresh = await createJWE({ accessToken: 'nfp_legacy', type: 'refresh' }, '7d');
  const legacyProxy = await createJWE({ accessToken: 'nfp_legacy', apisAllowed: [{ path: '/api/v1/deploys/:deploy_id', method: 'GET' }] }, '30m');

  assert.equal(await getNetlifyAccessToken(bearer(legacyAccess)), 'nfp_legacy');

  const refreshed = await refresh(legacyRefresh);
  assert.equal(refreshed.status, 200);
  assert.equal((await decryptJWE(refreshed.json.access_token)).typ, 'access', 'refresh upgrades to typed tokens');

  globalThis.fetch = (async () => new Response('ok')) as typeof fetch;
  try {
    assert.equal((await proxyCall(legacyProxy)).status, 200);
  } finally {
    globalThis.fetch = (async () => new Response('{}', { status: 401 })) as typeof fetch;
  }
});

async function tokenRequestLoggingAt(body: Record<string, string>) {
  const warnings: Record<string, any>[] = [];
  const errors: Record<string, any>[] = [];
  const mutedWarn = console.warn;
  const mutedError = console.error;
  console.warn = (line: string) => { warnings.push(JSON.parse(line)); };
  console.error = (line: string) => { errors.push(JSON.parse(line)); };
  try {
    const res = await handleCodeExchange(new Request(`${ISSUER}/oauth-server/token`, {
      method: 'POST',
      body: new URLSearchParams(body),
    }));
    return { status: res.statusCode, json: JSON.parse(res.body as string), warnings, errors };
  } finally {
    console.warn = mutedWarn;
    console.error = mutedError;
  }
}

test('/token answers unsupported_grant_type, at warn, for a grant type it does not support', async () => {
  for (const grantType of ['urn:ietf:params:oauth:grant-type:jwt-bearer', 'client_credentials', 'password', 'Authorization_Code']) {
    const res = await tokenRequestLoggingAt({ grant_type: grantType, assertion: 'eyJhbGciOiJSUzI1NiJ9.e30.sig', client_id: 'claude-client' });

    assert.equal(res.status, 400, grantType);
    assert.equal(res.json.error, 'unsupported_grant_type', grantType);
    assert.deepEqual(res.errors, [], grantType);
    const logged = res.warnings.find((line) => line.message === 'oauth error');
    assert.equal(logged?.error, 'unsupported_grant_type', grantType);
    assert.equal(logged?.grantType, grantType);
    assert.equal(logged?.client_id, 'claude-client');
  }
});

test('/token still treats a request without grant_type as a code exchange', async () => {
  const clientId = await registerClient(CLIENT_REDIRECT);
  const res = await serverRedirect(await authorize(clientId, CLIENT_REDIRECT));
  const code = new URL(res.headers!.Location as string).searchParams.get('code') as string;

  const tokens = await tokenRequestLoggingAt({ code, client_id: clientId, redirect_uri: CLIENT_REDIRECT, code_verifier: VERIFIER });
  assert.equal(tokens.status, 200);
  assert.equal((await decryptJWE(tokens.json.access_token)).typ, 'access');

  const emptyGrantType = await tokenRequestLoggingAt({ grant_type: '', code, client_id: clientId, redirect_uri: CLIENT_REDIRECT, code_verifier: VERIFIER });
  assert.equal(emptyGrantType.status, 200);

  const missingCode = await tokenRequestLoggingAt({ client_id: clientId, redirect_uri: CLIENT_REDIRECT, code_verifier: VERIFIER });
  assert.equal(missingCode.status, 400);
  assert.equal(missingCode.json.error, 'invalid_request');
});

test('authorize refuses a redirect the client did not register', async () => {
  const registered = await registerClient(CLIENT_REDIRECT);
  const cases: Array<[string, string, string, string]> = [
    ['unknown client', UNKNOWN_CLIENT_ID, 'https://oauthtesting12345.netlify.app/', 'invalid_client'],
    ['unknown client, loopback redirect', UNKNOWN_CLIENT_ID, 'http://127.0.0.1:3000/callback', 'invalid_client'],
    ['registered client, other redirect', registered, ATTACKER_REDIRECT, 'invalid_request'],
    ['static client, other redirect', staticClients[0].client_id, ATTACKER_REDIRECT, 'invalid_request'],
    ['undecryptable client_id', 'a..b.c.d', ATTACKER_REDIRECT, 'invalid_client'],
    ['unregistered custom scheme', registered, 'evil://callback', 'invalid_request'],
  ];

  for (const [name, clientId, redirectUri, error] of cases) {
    const res = await authorizeRaw(clientId, redirectUri);
    assert.equal(res.statusCode, 400, name);
    assert.equal(res.headers!.Location, undefined, name);
    const body = JSON.parse(res.body as string);
    assert.equal(body.error, error, name);
    if (error === 'invalid_client') {
      assert.equal(
        body.error_description,
        "This app's connection to Netlify is out of date. Remove Netlify from the app and add it again.",
        name,
      );
    }
  }
});

test('server-redirect refuses a signed state naming a redirect the client did not register', async () => {
  const registered = await registerClient(CLIENT_REDIRECT);
  for (const clientId of [registered, UNKNOWN_CLIENT_ID]) {
    const initState = await signInitState({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: ATTACKER_REDIRECT,
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
    });

    const res = await serverRedirect(initState);
    assert.equal(res.statusCode, 400);
    assert.equal(res.headers!.Location, undefined);
  }
});

test('authorize still accepts registered redirects, with loopback port variance', async () => {
  const native = await registerClient('http://127.0.0.1:3000/callback');
  assert.ok(await authorize(native, 'http://127.0.0.1:49152/callback'));
  const custom = await registerClient('cursor://anysphere.cursor-mcp/oauth/callback');
  assert.ok(await authorize(custom, 'cursor://anysphere.cursor-mcp/oauth/callback'));
  assert.ok(await authorize(staticClients[0].client_id, staticClients[0].redirect_uris[0]));
});

const CHATGPT_CLIENT_ID = '2m93QbON-vPRJMMIGA_MEzG1fkejj4JNAgb97ZC3gPd';
const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';

test('the pinned ChatGPT client signs in only through its registered redirect', async () => {
  const pinned = staticClients.find((client) => client.client_id === CHATGPT_CLIENT_ID);
  assert.deepEqual(pinned?.redirect_uris, [CHATGPT_REDIRECT]);

  const initState = await authorize(CHATGPT_CLIENT_ID, CHATGPT_REDIRECT);
  const redirected = await serverRedirect(initState);
  assert.equal(redirected.statusCode, 303);
  const location = new URL(redirected.headers!.Location as string);
  assert.equal(`${location.origin}${location.pathname}`, CHATGPT_REDIRECT);
  const code = location.searchParams.get('code') as string;

  // No client secret: ChatGPT is a public client and proves itself with PKCE.
  const tokens = await exchange(code, CHATGPT_CLIENT_ID, CHATGPT_REDIRECT);
  assert.equal(tokens.status, 200);
  assert.ok(tokens.json.access_token);
});

test('the pinned ChatGPT client is refused at authorize for any other redirect', async () => {
  for (const redirectUri of ['https://chatgpt-copy.example/cb', 'vscode-insiders://openai.chatgpt/connector/oauth_callback']) {
    const res = await authorizeRaw(CHATGPT_CLIENT_ID, redirectUri);
    assert.equal(res.statusCode, 400, redirectUri);
    assert.equal(res.headers!.Location, undefined, redirectUri);
    assert.equal(JSON.parse(res.body as string).error, 'invalid_request', redirectUri);
  }
});

test('server-redirect refuses a signed state pairing the pinned ChatGPT client with another redirect', async () => {
  const initState = await signInitState({
    response_type: 'code',
    client_id: CHATGPT_CLIENT_ID,
    redirect_uri: ATTACKER_REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
  });

  const res = await serverRedirect(initState);
  assert.equal(res.statusCode, 400);
  assert.equal(res.headers!.Location, undefined);
});
