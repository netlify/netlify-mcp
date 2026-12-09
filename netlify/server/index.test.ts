import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { Context } from '@netlify/functions';
import server from './index.ts';
import { config as eventsRelayConfig } from '../functions/events-relay.ts';
import { config as mcpConfig } from '../functions/mcp.ts';
import { config as serverCardConfig } from '../functions/server-card.ts';

const context = {} as Context;

const get = (path: string) => server(new Request(`https://mcp.netlify.com${path}`), context);

test('server: serves the server card on both of its paths', async () => {
  for (const path of ['/mcp/server-card', '/.well-known/mcp/server-card.json']) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('content-type'), 'application/mcp-server-card+json', path);
  }
});

test('server: sends /mcp to the MCP handler', async () => {
  // An unauthenticated GET is answered by the MCP handler's own auth gate.
  const res = await get('/mcp');
  assert.equal(res.status, 401);
  assert.ok(res.headers.get('www-authenticate'));
});

test('server: sends /events/relay/* to the relay handler', async () => {
  // The relay only takes POST, and says so in its own JSON shape.
  const res = await get('/events/relay/not-a-subscription');
  assert.equal(res.status, 405);
  assert.deepEqual(await res.json(), { ok: false, error: 'method not allowed' });
});

test('server: answers 404 for a path no function declares', async () => {
  const res = await get('/mcp/unknown');
  assert.equal(res.status, 404);
  assert.equal(await res.text(), 'Not found');
});

test('server: the paths it routes are the ones the functions declare', () => {
  const declared = [mcpConfig.path, eventsRelayConfig.path, serverCardConfig.path].flat();
  assert.deepEqual(declared.sort(), [
    '/.well-known/mcp/server-card.json',
    '/events/relay/*',
    '/mcp',
    '/mcp/server-card',
  ]);
});
