import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';

import { completeToolAnnotations } from '../tool-utils.ts';

const testRequest = () =>
  new Request('https://netlify-mcp.netlify.app/mcp', {
    headers: { Authorization: 'Bearer nfp_test_token' },
  });

const connectedAt = '2026-12-01T10:00:00.000Z';
const mine = { connected: true, external_label: 'me@example.com', connected_at: connectedAt };
const teams = { connected: true, external_label: 'team@example.com', connected_at: connectedAt };
const notConnected = { connected: false };

const connections = [
  {
    service: 'airtable',
    name: 'Airtable',
    ...notConnected,
    surfaces: [
      { name: 'agent', auth: 'oauth', ...notConnected },
      { name: 'runtime', auth: 'oauth', ...teams },
    ],
  },
  {
    service: 'resend',
    name: 'Resend',
    ...notConnected,
    surfaces: [
      { name: 'agent', auth: 'token', ...notConnected },
      { name: 'runtime', auth: 'token', ...notConnected },
    ],
  },
  { service: 'figma', name: 'Figma', ...mine },
  {
    service: 'linear',
    name: 'Linear',
    ...mine,
    surfaces: [
      { name: 'agent', ...mine },
      { name: 'runtime', ...teams, needs_reconsent: true },
    ],
  },
];

const userConnections = [
  {
    connection_id: 'conn_1',
    service: 'figma',
    name: 'Figma',
    external_label: 'me@example.com',
    connected_at: connectedAt,
    needs_reconsent: false,
    used_in: [{ team: { id: 'team_1', name: 'Team' }, projects: [{ id: 'site-1', name: 'my-site' }], hidden_count: 1 }],
  },
  { connection_id: 'conn_2', service: 'github', name: 'GitHub', external_label: 'work', needs_reconsent: true },
  { connection_id: 'conn_3', service: 'github', name: 'GitHub', external_label: 'personal' },
];

const SITE = 'GET /api/v1/sites/site-1';
const SITE_CONNECTIONS = 'GET /api/v1/sites/site-1/connections';
const USER_CONNECTIONS = 'GET /api/v1/user/connections';

const replies: Record<string, () => Response> = {
  [SITE]: () => Response.json({ id: 'site-1', name: 'my-site' }),
  [SITE_CONNECTIONS]: () => Response.json({ connections }),
  [USER_CONNECTIONS]: () => Response.json({ connections: userConnections }),
};

const noContent = () => new Response(null, { status: 204 });

function netlifyAPI(t: TestContext, extra: Record<string, () => Response> = {}) {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    assert.equal(url.origin, 'https://api.netlify.com');
    const call = `${request.method} ${url.pathname}`;
    calls.push(call);
    const reply = { ...replies, ...extra }[call];
    if (!reply) throw new Error(`Unexpected API call: ${call}`);
    return reply();
  });
  return calls;
}

const writes = (calls: string[]) => calls.filter((call) => !call.startsWith('GET '));

const pageUrl = (service: string, surface: string) =>
  `https://app.netlify.com/projects/my-site/connections?connector=${service}&surface=${surface}&source=mcp`;

test('get-connectors lists what agent runs and the live app of a project use', async (t) => {
  const { getConnectorsDomainTool } = await import('./get-connectors.ts');
  const calls = netlifyAPI(t);

  const result = JSON.parse(await getConnectorsDomainTool.cb({ siteId: 'site-1' }, { request: testRequest() }));

  assert.deepEqual(calls, [SITE_CONNECTIONS]);
  assert.deepEqual(result, [
    { service: 'airtable', name: 'Airtable', surface: 'runtime', status: 'connected', account: 'team@example.com', connectedAt },
    { service: 'figma', name: 'Figma', surface: 'agent', status: 'connected', account: 'me@example.com', connectedAt },
    { service: 'linear', name: 'Linear', surface: 'agent', status: 'connected', account: 'me@example.com', connectedAt },
    { service: 'linear', name: 'Linear', surface: 'runtime', status: 'needs_reconnecting', account: 'team@example.com', connectedAt },
  ]);
});

test("get-connectors without a project lists the user's own connections", async (t) => {
  const { getConnectorsDomainTool } = await import('./get-connectors.ts');
  const calls = netlifyAPI(t);

  const result = JSON.parse(await getConnectorsDomainTool.cb({}, { request: testRequest() }));

  assert.deepEqual(calls, [USER_CONNECTIONS]);
  assert.deepEqual(result, [
    {
      connectionId: 'conn_1',
      service: 'figma',
      name: 'Figma',
      status: 'connected',
      account: 'me@example.com',
      connectedAt,
      projects: ['my-site'],
      hiddenProjects: 1,
    },
    {
      connectionId: 'conn_2',
      service: 'github',
      name: 'GitHub',
      status: 'needs_reconnecting',
      account: 'work',
      connectedAt: null,
      projects: [],
      hiddenProjects: 0,
    },
    {
      connectionId: 'conn_3',
      service: 'github',
      name: 'GitHub',
      status: 'connected',
      account: 'personal',
      connectedAt: null,
      projects: [],
      hiddenProjects: 0,
    },
  ]);
});

test('get-connectors says when a project has no connectors instead of throwing', async (t) => {
  const { getConnectorsDomainTool } = await import('./get-connectors.ts');
  netlifyAPI(t, { [SITE_CONNECTIONS]: () => Response.json({ error: 'internal detail' }, { status: 404 }) });

  const result = await getConnectorsDomainTool.cb({ siteId: 'site-1' }, { request: testRequest() });

  assert.match(result, /Connectors are not enabled for this project/);
  assert.doesNotMatch(result, /internal detail/);
});

test('connect-connector returns the Connectors page link for the use asked for', async (t) => {
  const { connectConnectorDomainTool } = await import('./connect-connector.ts');
  const calls = netlifyAPI(t);

  const result = JSON.parse(
    await connectConnectorDomainTool.cb({ siteId: 'site-1', service: 'resend', surface: 'runtime' }, { request: testRequest() }),
  );

  assert.deepEqual(calls.sort(), [SITE, SITE_CONNECTIONS]);
  assert.equal(result.status, 'pending');
  assert.equal(result.surface, 'runtime');
  assert.equal(result.url, pageUrl('resend', 'runtime'));
  assert.equal(
    result.userSteps,
    'Open the url. In the dialog that opens there, paste your Resend API key. Only a team owner can connect the live app.',
  );
  assert.match(result.nextStep, /Give the user the url and tell them userSteps/);
  assert.match(result.nextStep, /call connect-connector again/);
});

test('connect-connector says how the user connects: a sign-in, or a form of credentials', async (t) => {
  const { connectConnectorDomainTool } = await import('./connect-connector.ts');
  const snowflake = { service: 'snowflake', name: 'Snowflake', ...notConnected, auth: 'token', auth_style: 'fields' };
  netlifyAPI(t, { [SITE_CONNECTIONS]: () => Response.json({ connections: [...connections, snowflake] }) });
  const stepsFor = async (service: string) =>
    JSON.parse(await connectConnectorDomainTool.cb({ siteId: 'site-1', service }, { request: testRequest() })).userSteps;

  assert.equal(
    await stepsFor('airtable'),
    'Open the url. In the dialog that opens there, sign in to Airtable and approve access.',
  );
  assert.equal(await stepsFor('snowflake'), 'Open the url. In the dialog that opens there, enter your Snowflake credentials.');
});

test('connect-connector connects agent runs when no use is named, and finds a service by its name', async (t) => {
  const { connectConnectorDomainTool } = await import('./connect-connector.ts');
  netlifyAPI(t);

  const result = JSON.parse(
    await connectConnectorDomainTool.cb({ siteId: 'site-1', service: 'Airtable' }, { request: testRequest() }),
  );

  assert.equal(result.service, 'airtable');
  assert.equal(result.url, pageUrl('airtable', 'agent'));
});

test('connect-connector links a connection that needs reconnecting', async (t) => {
  const { connectConnectorDomainTool } = await import('./connect-connector.ts');
  netlifyAPI(t);

  const result = JSON.parse(
    await connectConnectorDomainTool.cb({ siteId: 'site-1', service: 'linear', surface: 'runtime' }, { request: testRequest() }),
  );

  assert.equal(result.status, 'pending');
  assert.equal(
    result.userSteps,
    "Open the url. In Linear's row there, choose Reconnect Linear, then sign in to Linear and approve access. Only a team owner can connect the live app.",
  );
  assert.equal(result.url, pageUrl('linear', 'runtime'));
});

test('connect-connector leaves the live app alone unless it is named', async (t) => {
  const { connectConnectorDomainTool } = await import('./connect-connector.ts');
  netlifyAPI(t);
  const connect = async (service: string) =>
    JSON.parse(await connectConnectorDomainTool.cb({ siteId: 'site-1', service }, { request: testRequest() }));

  assert.deepEqual(await connect('linear'), { service: 'linear', name: 'Linear', surface: 'agent', status: 'connected' });
  assert.equal((await connect('resend')).url, pageUrl('resend', 'agent'));
});

test('connect-connector reports a service that is already connected, with no link', async (t) => {
  const { connectConnectorDomainTool } = await import('./connect-connector.ts');
  netlifyAPI(t);

  const figma = JSON.parse(
    await connectConnectorDomainTool.cb({ siteId: 'site-1', service: 'figma' }, { request: testRequest() }),
  );
  const airtable = JSON.parse(
    await connectConnectorDomainTool.cb({ siteId: 'site-1', service: 'airtable', surface: 'runtime' }, { request: testRequest() }),
  );

  assert.deepEqual(figma, { service: 'figma', name: 'Figma', surface: 'agent', status: 'connected' });
  assert.deepEqual(airtable, { service: 'airtable', name: 'Airtable', surface: 'runtime', status: 'connected' });
});

test('connect-connector refuses a service the project does not offer, and a use the service does not have', async (t) => {
  const { connectConnectorDomainTool } = await import('./connect-connector.ts');
  netlifyAPI(t);

  const unknown = await connectConnectorDomainTool.cb({ siteId: 'site-1', service: 'notion' }, { request: testRequest() });
  const agentOnly = await connectConnectorDomainTool.cb(
    { siteId: 'site-1', service: 'figma', surface: 'runtime' },
    { request: testRequest() },
  );

  assert.equal(
    unknown,
    'No connector named "notion" is available for my-site. The user can see the ones that are at https://app.netlify.com/projects/my-site/connections',
  );
  assert.equal(agentOnly, "Figma can't be connected to the live app.");
});

test('disconnect-connector revokes the connection of the use asked for', async (t) => {
  const { disconnectConnectorDomainTool } = await import('./disconnect-connector.ts');
  const calls = netlifyAPI(t, {
    'DELETE /api/v1/sites/site-1/connections/linear/runtime': noContent,
    'DELETE /api/v1/sites/site-1/connections/linear': noContent,
  });

  const liveApp = await disconnectConnectorDomainTool.cb(
    { siteId: 'site-1', service: 'linear', surface: 'runtime' },
    { request: testRequest() },
  );
  const agentRuns = await disconnectConnectorDomainTool.cb(
    { siteId: 'site-1', service: 'linear', surface: 'agent' },
    { request: testRequest() },
  );

  assert.equal(liveApp, 'Disconnected Linear from the live app.');
  assert.equal(agentRuns, 'Disconnected Linear from agent runs.');
  assert.deepEqual(writes(calls), [
    'DELETE /api/v1/sites/site-1/connections/linear/runtime',
    'DELETE /api/v1/sites/site-1/connections/linear',
  ]);
});

test('disconnect-connector picks the one connected use', async (t) => {
  const { disconnectConnectorDomainTool } = await import('./disconnect-connector.ts');
  const calls = netlifyAPI(t, { 'DELETE /api/v1/sites/site-1/connections/airtable/runtime': noContent });

  const result = await disconnectConnectorDomainTool.cb({ siteId: 'site-1', service: 'airtable' }, { request: testRequest() });

  assert.equal(result, 'Disconnected Airtable from the live app.');
  assert.deepEqual(writes(calls), ['DELETE /api/v1/sites/site-1/connections/airtable/runtime']);
});

test('disconnect-connector sends nothing when it cannot tell what to disconnect', async (t) => {
  const { disconnectConnectorDomainTool } = await import('./disconnect-connector.ts');
  const calls = netlifyAPI(t);
  const disconnect = (service: string, surface?: 'agent' | 'runtime') =>
    disconnectConnectorDomainTool.cb({ siteId: 'site-1', service, surface }, { request: testRequest() });

  assert.equal(await disconnect('linear'), "Linear serves agent runs and the live app. Pass surface 'agent' or 'runtime'.");
  assert.equal(await disconnect('resend'), 'Resend is not connected.');
  assert.equal(await disconnect('airtable', 'agent'), 'Airtable is not connected to agent runs.');
  assert.match(await disconnect('notion'), /No connector named "notion" is available/);
  assert.deepEqual(writes(calls), []);
});

test("disconnect-connector says only team owners can change a live app's connectors", async (t) => {
  const { disconnectConnectorDomainTool } = await import('./disconnect-connector.ts');
  netlifyAPI(t, {
    'DELETE /api/v1/sites/site-1/connections/linear/runtime': () =>
      Response.json({ error: 'internal detail' }, { status: 403 }),
  });

  const result = await disconnectConnectorDomainTool.cb(
    { siteId: 'site-1', service: 'linear', surface: 'runtime' },
    { request: testRequest() },
  );

  assert.equal(result, 'Only team owners can change the connectors a live app uses.');
});

test("disconnect-connector without a project removes the user's connection from every project", async (t) => {
  const { disconnectConnectorDomainTool } = await import('./disconnect-connector.ts');
  const calls = netlifyAPI(t, {
    'DELETE /api/v1/user/connections/conn_1': noContent,
    'DELETE /api/v1/user/connections/conn_3': noContent,
  });

  const byService = await disconnectConnectorDomainTool.cb({ service: 'figma' }, { request: testRequest() });
  const byId = await disconnectConnectorDomainTool.cb({ service: 'conn_3' }, { request: testRequest() });

  assert.equal(byService, 'Disconnected Figma from every project.');
  assert.equal(byId, 'Disconnected GitHub from every project.');
  assert.deepEqual(writes(calls), ['DELETE /api/v1/user/connections/conn_1', 'DELETE /api/v1/user/connections/conn_3']);
});

test('disconnect-connector without a project asks for the connection when a service has several', async (t) => {
  const { disconnectConnectorDomainTool } = await import('./disconnect-connector.ts');
  const calls = netlifyAPI(t);
  const disconnect = (service: string, surface?: 'agent' | 'runtime') =>
    disconnectConnectorDomainTool.cb({ service, surface }, { request: testRequest() });

  assert.equal(
    await disconnect('github'),
    'The user has several github connections: conn_2 (GitHub, work), conn_3 (GitHub, personal). Pass the connectionId of one as service.',
  );
  assert.equal(
    await disconnect('notion'),
    'The user has no connection to "notion". Call get-connectors without a siteId to see theirs.',
  );
  assert.equal(await disconnect('figma', 'runtime'), "A live app's connectors belong to a project. Pass its siteId.");
  assert.deepEqual(writes(calls), []);
});

test('disconnect-connector never takes an empty siteId for every project', async (t) => {
  const { disconnectConnectorDomainTool } = await import('./disconnect-connector.ts');
  const { getConnectorsDomainTool } = await import('./get-connectors.ts');
  const { UNAVAILABLE_MESSAGE } = await import('./connector-utils.ts');
  const calls = netlifyAPI(t, { 'GET /api/v1/sites//connections': () => new Response(null, { status: 404 }) });
  const emptySite = { service: 'figma', siteId: '' };

  assert.equal(disconnectConnectorDomainTool.inputSchema.safeParse(emptySite).success, false);
  assert.equal(getConnectorsDomainTool.inputSchema.safeParse({ siteId: '' }).success, false);
  assert.equal(await disconnectConnectorDomainTool.cb(emptySite, { request: testRequest() }), UNAVAILABLE_MESSAGE);
  assert.deepEqual(calls, ['GET /api/v1/sites//connections']);
});

test('disconnect-connector rejects with NetlifyApiError when the API fails', async (t) => {
  const { disconnectConnectorDomainTool } = await import('./disconnect-connector.ts');
  const { NetlifyApiError } = await import('../../utils/api-networking.ts');
  netlifyAPI(t, {
    'DELETE /api/v1/user/connections/conn_1': () => Response.json({ error: 'Could not remove the connection' }, { status: 502 }),
  });

  await assert.rejects(
    disconnectConnectorDomainTool.cb({ service: 'figma' }, { request: testRequest() }),
    (error: unknown) => error instanceof NetlifyApiError && error.status === 502,
  );
});

test('only disconnect-connector writes, and it warns that it deletes', async () => {
  const { connectorDomainTools } = await import('./index.ts');
  const hints = Object.fromEntries(
    connectorDomainTools.map((tool) => [tool.operation, completeToolAnnotations(tool.toolAnnotations)]),
  );

  assert.deepEqual(Object.keys(hints), ['get-connectors', 'connect-connector', 'disconnect-connector']);
  assert.equal(hints['get-connectors'].readOnlyHint, true);
  assert.equal(hints['connect-connector'].readOnlyHint, true);
  assert.equal(hints['disconnect-connector'].readOnlyHint, false);
  assert.equal(hints['disconnect-connector'].destructiveHint, true);
});
