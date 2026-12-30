import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

process.env.OAUTH_ISSUER = 'https://mcp.example.com';
process.env.JWE_SECRET = 'test-only-write-failures-secret-at-least-32-chars';

const mcp = (await import('../mcp.ts')).default;

beforeEach(() => {
  for (const method of ['log', 'warn', 'error'] as const) {
    mock.method(console, method, () => {});
  }
});
afterEach(() => mock.restoreAll());

type Surface = 'grouped' | 'granular';

// A 2026-07-28 request is answered after the tool has run. A 2025-era one streams
// its reply, so the handler can return before it sees a 401 from the tool.
const MODERN = '2026-07-28';
const ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

async function postToolCall(
  surface: Surface,
  operation: string,
  params: Record<string, unknown>,
  protocolVersion = '2025-11-25',
) {
  const name = surface === 'granular' ? `netlify-project-${operation}` : 'netlify-project-services-updater';
  const modern = protocolVersion === MODERN;
  return mcp(
    new Request('https://mcp.example.com/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer nfp_write_failures_test',
        'mcp-protocol-version': protocolVersion,
        ...(modern ? { 'Mcp-Method': 'tools/call', 'Mcp-Name': name } : {}),
        'user-agent': surface === 'granular' ? 'openai-mcp/1.0.0' : 'test-client',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          ...(modern ? { _meta: ENVELOPE } : {}),
          name,
          arguments: surface === 'granular' ? params : { selectSchema: { operation, params } },
        },
      }),
    }),
    {} as any,
  );
}

async function callTool(...args: Parameters<typeof postToolCall>) {
  const response = await postToolCall(...args);
  const text = await response.text();
  const framed = text.match(/^event: message\ndata: (.*)$/m);
  return JSON.parse(framed ? framed[1] : text).result;
}

const respondWith = (status: number, body: string) =>
  mock.method(globalThis, 'fetch', async () => new Response(body, { status }));

// The token passes the check on arrival, the write gets a 401, and the handler's
// second /user check gets `confirm`. Returns the API calls made, in order.
function respondToWrite({ confirm }: { confirm: number }) {
  const calls: string[] = [];
  mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'api.netlify.com') return new Response('', { status: 404 });
    const call = url.pathname === '/api/v1/user' ? 'user' : 'write';
    const status = call === 'write' ? 401 : calls.includes('write') ? confirm : 200;
    calls.push(call);
    return new Response(JSON.stringify({ id: 'user-1', message: 'nope' }), { status });
  });
  return calls;
}

const failures: Array<{
  name: string;
  operation: string;
  params: Record<string, unknown>;
  status: number;
  body?: string;
  text: RegExp;
}> = [
  {
    name: 'create-new-project on a 500',
    operation: 'create-new-project',
    params: { name: 'my-site' },
    status: 500,
    text: /Failed to create project: 500/,
  },
  {
    name: 'create-new-project after repeated name conflicts',
    operation: 'create-new-project',
    params: { name: 'always-taken' },
    status: 422,
    text: /always-taken.*already taken/,
  },
  {
    name: 'create-new-project with no name to retry',
    operation: 'create-new-project',
    params: {},
    status: 422,
    text: /couldn't generate a unique project name/,
  },
  {
    name: 'update-project-name on a 500',
    operation: 'update-project-name',
    params: { siteId: 'site-1', name: 'new-name' },
    status: 500,
    text: /Failed to update project name: 500/,
  },
  {
    name: 'update-project-name on a name conflict',
    operation: 'update-project-name',
    params: { siteId: 'site-1', name: 'taken-name' },
    status: 422,
    text: /taken-name.*already taken/,
  },
  {
    name: 'create-new-project on an empty 200 body',
    operation: 'create-new-project',
    params: { name: 'my-site' },
    status: 200,
    body: '',
    text: /Failed to create project/,
  },
  {
    name: 'create-new-project on a non-JSON 200 body',
    operation: 'create-new-project',
    params: { name: 'my-site' },
    status: 200,
    body: 'Bad Gateway',
    text: /Failed to create project: 200/,
  },
  {
    name: 'update-project-name on an empty 200 body',
    operation: 'update-project-name',
    params: { siteId: 'site-1', name: 'new-name' },
    status: 200,
    body: '',
    text: /Failed to update project name/,
  },
  {
    name: 'update-project-name on a non-JSON 200 body',
    operation: 'update-project-name',
    params: { siteId: 'site-1', name: 'new-name' },
    status: 200,
    body: 'Bad Gateway',
    text: /Failed to update project name: 200/,
  },
];

for (const surface of ['grouped', 'granular'] as const) {
  for (const { name, operation, params, status, body, text } of failures) {
    test(`${surface}: ${name} is an error result that keeps its message`, async () => {
      respondWith(status, body ?? JSON.stringify({ message: 'nope' }));

      const result = await callTool(surface, operation, params);

      assert.equal(result.isError, true, JSON.stringify(result));
      assert.match(result.content[0].text, text);
    });
  }

  for (const { operation, params } of [
    { operation: 'create-new-project', params: { name: 'my-site' } },
    { operation: 'update-project-name', params: { siteId: 'site-1', name: 'new-name' } },
  ]) {
    // A 401 isn't always a bad token (a plan limit, say): /user decides.
    test(`${surface}: ${operation} on a 401 with a valid token is an error result`, async () => {
      const calls = respondToWrite({ confirm: 200 });

      const result = await callTool(surface, operation, params, MODERN);

      assert.deepEqual(calls, ['user', 'write', 'user']);
      assert.equal(result.isError, true, JSON.stringify(result));
      assert.match(result.content[0].text, /401/);
    });

    test(`${surface}: ${operation} on a 401 with a rejected token asks the client to sign in`, async () => {
      const calls = respondToWrite({ confirm: 401 });

      const response = await postToolCall(surface, operation, params, MODERN);

      assert.deepEqual(calls, ['user', 'write', 'user']);
      assert.equal(response.status, 401);
    });
  }

  test(`${surface}: a successful create is not an error result`, async () => {
    respondWith(200, JSON.stringify({ id: 'site-1', name: 'my-site', account_id: 'team-one' }));

    const result = await callTool(surface, 'create-new-project', { name: 'my-site' });

    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.match(result.content[0].text, /my-site/);
  });

  test(`${surface}: a successful rename is not an error result`, async () => {
    respondWith(200, JSON.stringify({ id: 'site-1', name: 'new-name', account_id: 'team-one' }));

    const result = await callTool(surface, 'update-project-name', { siteId: 'site-1', name: 'new-name' });

    assert.notEqual(result.isError, true, JSON.stringify(result));
    assert.match(result.content[0].text, /new-name/);
  });
}
