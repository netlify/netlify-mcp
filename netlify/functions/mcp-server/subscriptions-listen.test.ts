// Drives the REAL handler (netlify/functions/mcp.ts) with a 2026-07-28
// `subscriptions/listen`. Every listen stream held open is a Netlify Function
// running until its timeout, so the handler must close it right after the
// acknowledgement, and must close any stream when the client goes away.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.OAUTH_ISSUER = 'https://mcp.example.com';
process.env.JWE_SECRET = 'test-only-auth-jwe-secret-at-least-32-chars';
process.env.EVENTS_RELAY_JWE_SECRET = 'test-only-events-relay-secret-at-least-32-chars';

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any) => {
  const url = String(input?.url ?? input);
  if (!url.includes('/api/v1/user')) return realFetch(input, init);
  return new Response(JSON.stringify({ id: 'u1' }), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;

const mcp = (await import('../mcp.ts')).default;
const { createJWE } = await import('./utils.ts');

const origLog = console.log;
console.log = () => {};
after(() => {
  console.log = origLog;
  globalThis.fetch = realFetch;
});

const ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

async function post(method: string, params: Record<string, unknown>, signal?: AbortSignal) {
  const token = await createJWE({ accessToken: 'nfp_test_token', identity: { userId: 'u1', teamId: 't1' } }, '1h');
  return mcp(new Request('https://mcp.example.com/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2026-07-28',
      'Mcp-Method': method,
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', method, id: 1, params: { _meta: ENVELOPE, ...params } }),
    signal,
  }), {} as any);
}

// Reads the body to the end, failing if it is still open after `ms`.
async function readToEnd(response: Response, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`stream still open after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([response.text(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

test('subscriptions/listen is acknowledged and the stream closes at once', async () => {
  const response = await post('subscriptions/listen', {
    notifications: { toolsListChanged: true, resourcesListChanged: true },
  });
  assert.equal(response.status, 200);
  const text = await readToEnd(response, 2_000);
  assert.match(text, /notifications\/subscriptions\/acknowledged/);
  assert.match(text, /"resultType":"complete"/);
});

test('list-changed is not advertised, since this server never sends it', async () => {
  const response = await post('server/discover', {});
  const text = await readToEnd(response, 2_000);
  const framed = text.match(/^data: (.*)$/m);
  const capabilities = JSON.parse(framed ? framed[1] : text).result.capabilities;
  assert.equal(capabilities.tools?.listChanged, false);
  if (capabilities.resources) assert.equal(capabilities.resources.listChanged, false);
});
