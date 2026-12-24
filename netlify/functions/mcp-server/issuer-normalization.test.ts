import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildAuthServerMetadata, buildProtectedResourceMetadata } from './metadata.ts';

test('OAuth issuer and PRM authorization_servers omit trailing slash', () => {
  const prev = process.env.OAUTH_ISSUER;
  try {
    process.env.OAUTH_ISSUER = 'https://netlify-mcp.netlify.app/';
    const asMeta = buildAuthServerMetadata();
    const prm = buildProtectedResourceMetadata();

    assert.equal(asMeta.issuer, 'https://netlify-mcp.netlify.app');
    assert.deepEqual(prm.authorization_servers, ['https://netlify-mcp.netlify.app']);
    assert.equal(prm.resource, 'https://netlify-mcp.netlify.app/mcp');
    assert.equal(asMeta.authorization_endpoint.startsWith('https://netlify-mcp.netlify.app/'), true);
  } finally {
    if (prev === undefined) delete process.env.OAUTH_ISSUER;
    else process.env.OAUTH_ISSUER = prev;
  }
});
