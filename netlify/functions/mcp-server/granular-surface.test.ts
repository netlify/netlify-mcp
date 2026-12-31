// Drives the REAL handler (netlify/functions/mcp.ts) so the wiring is covered,
// not just the pieces. src/tools/granular-tools.test.ts imports the tool
// definitions directly and checks isOpenAIMCPClient in isolation — which means
// deleting `|| openAIClient` from mcp.ts, or the `tool.description ??`
// preference in registerDomainTools, would leave it entirely green. These tests
// fail in both cases.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.OAUTH_ISSUER = 'https://mcp.example.com';
process.env.JWE_SECRET = 'test-only-auth-jwe-secret-at-least-32-chars';
process.env.EVENTS_RELAY_JWE_SECRET = 'test-only-events-relay-secret-at-least-32-chars';

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any) => {
  const url = String(input?.url ?? input);
  if (url.includes('/api/v1/user')) {
    return new Response(JSON.stringify({ id: 'u1' }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }
  return realFetch(input, init);
}) as typeof fetch;

const mcp = (await import('../mcp.ts')).default;

const origLog = console.log;
before(() => { console.log = () => {}; });
after(() => { console.log = origLog; globalThis.fetch = realFetch; });

async function toolsList(userAgent?: string, url = 'https://mcp.example.com/mcp') {
  const response = await mcp(new Request(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer nfp_token_for_tests',
      'mcp-protocol-version': '2025-11-25',
      ...(userAgent ? { 'user-agent': userAgent } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  }), {} as any);
  const text = await response.text();
  const framed = text.match(/^event: message\ndata: (.*)$/m);
  return JSON.parse(framed ? framed[1] : text).result.tools as any[];
}

const GROUPED = 'netlify-project-services-updater';
const GRANULAR = 'netlify-project-manage-env-vars';

test('an openai-mcp user agent gets the granular surface end to end', async () => {
  const names = (await toolsList('openai-mcp/1.0.0')).map(t => t.name);
  assert.ok(names.includes(GRANULAR), 'expected one tool per operation');
  assert.equal(names.includes(GROUPED), false, 'expected no grouped selector tool');
});

test('every other client still gets the grouped surface', async () => {
  const names = (await toolsList('some-other-client/2.0')).map(t => t.name);
  assert.ok(names.includes(GROUPED), 'expected the grouped selector tool');
  assert.equal(names.includes(GRANULAR), false, 'expected no per-operation tools');
  // And a request with no user-agent at all must not trip the granular path.
  const anon = (await toolsList()).map(t => t.name);
  assert.ok(anon.includes(GROUPED));
});

test('?verbose=true still opts in for a non-openai client', async () => {
  const names = (await toolsList('some-other-client/2.0', 'https://mcp.example.com/mcp?verbose=true'))
    .map(t => t.name);
  assert.ok(names.includes(GRANULAR), 'the manual opt-in must keep working');
});

test('granular tools carry their own description, not the generated stub', async () => {
  // Guards the `tool.description ??` preference in registerDomainTools.
  const tools = await toolsList('openai-mcp/1.0.0');
  for (const tool of tools) {
    assert.ok(tool.description, `${tool.name} has no description`);
    assert.equal(
      /^[a-z-]+ operation for Netlify /.test(tool.description), false,
      `${tool.name} fell back to the generated stub: "${tool.description}"`,
    );
  }
});

test('the two names flagged as unclear are overridden', async () => {
  // `netlify-deploy-deploy-site` stuttered, and
  // `netlify-extension-initialize-database` named something the tool does not
  // do — it returns written setup steps and provisions nothing.
  const names = (await toolsList('openai-mcp/1.0.0')).map(t => t.name);
  assert.ok(names.includes('netlify-deploy-site'));
  assert.ok(names.includes('netlify-get-database-setup-steps'));
  for (const stale of ['netlify-deploy-deploy-site', 'netlify-extension-initialize-database']) {
    assert.equal(names.includes(stale), false, `${stale} should be gone`);
  }
});

test('overriding a granular name does not change the operation id', async () => {
  // The operation id is part of the grouped selector's schema, so renaming the
  // granular tool must not leak into it and break existing callers.
  const grouped = await toolsList('some-other-client/2.0');
  const deployUpdater = grouped.find(t => t.name === 'netlify-deploy-services-updater');
  assert.ok(deployUpdater, 'grouped deploy updater should still exist');
  assert.match(JSON.stringify(deployUpdater.inputSchema), /"const":"deploy-site"/);
});

test('granular tools carry explicit behaviour hints', async () => {
  const tools = await toolsList('openai-mcp/1.0.0');
  for (const tool of tools) {
    for (const key of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) {
      assert.equal(
        typeof tool.annotations?.[key], 'boolean',
        `${tool.name} is missing a boolean ${key}`,
      );
    }
  }
  // The three real deletes, and nothing else, warn about destruction.
  const destructive = tools.filter(t => t.annotations.destructiveHint).map(t => t.name).sort();
  assert.deepEqual(destructive, [
    'netlify-disconnect-connector',
    'netlify-extension-change-extension-installation',
    'netlify-project-manage-env-vars',
    'netlify-project-manage-form-submissions',
    'netlify-project-update-project-name',
    'netlify-project-update-visitor-access-controls',
  ]);
});

test('connectors are exposed on both surfaces, with only the disconnect as a write', async () => {
  const granular = (await toolsList('openai-mcp/1.0.0')).map(t => t.name);
  for (const name of ['netlify-get-connectors', 'netlify-connect-connector', 'netlify-disconnect-connector']) {
    assert.ok(granular.includes(name), `expected ${name}`);
  }

  const grouped = await toolsList('some-other-client/2.0');
  const reader = grouped.find(t => t.name === 'netlify-connector-services-reader');
  const updater = grouped.find(t => t.name === 'netlify-connector-services-updater');
  assert.match(JSON.stringify(reader.inputSchema), /"const":"get-connectors"/);
  assert.match(JSON.stringify(reader.inputSchema), /"const":"connect-connector"/);
  assert.match(JSON.stringify(updater.inputSchema), /"const":"disconnect-connector"/);
  assert.equal(updater.annotations.destructiveHint, true);
});

test('feedback is exposed as a write-only tool on both surfaces', async () => {
  const granular = await toolsList('openai-mcp/1.0.0');
  const submit = granular.find(t => t.name === 'netlify-submit-feedback');
  assert.ok(submit, 'expected the granular feedback tool');
  assert.equal(submit.annotations.readOnlyHint, false);
  assert.equal(submit.annotations.destructiveHint, false);

  const grouped = await toolsList('some-other-client/2.0');
  const names = grouped.map(t => t.name);
  assert.ok(names.includes('netlify-feedback-services-updater'));
  // The grouped tool must still carry the sensitive-data warning and limits.
  const updater = grouped.find(t => t.name === 'netlify-feedback-services-updater');
  assert.match(updater.description, /Never include secrets/);
  assert.match(updater.description, /per day/);
  assert.match(updater.description, /write-only/);
  // Other grouped tools keep their plain operation list.
  const deployUpdater = grouped.find(t => t.name === 'netlify-deploy-services-updater');
  assert.doesNotMatch(deployUpdater.description, /deploy-site\./);
  // There must never be a way to read feedback back out through the server.
  assert.equal(names.includes('netlify-feedback-services-reader'), false);
  for (const tool of [...granular, ...grouped]) {
    if (!/feedback/.test(tool.name)) continue;
    assert.equal(tool.annotations.readOnlyHint, false, `${tool.name} must not read feedback`);
  }
});
