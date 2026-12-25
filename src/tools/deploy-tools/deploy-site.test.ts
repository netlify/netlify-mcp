import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('remote deploy-site builds a proxy URL with no double slash', async () => {
  // A bare-origin issuer is what production uses; getOAuthIssuer()
  // canonicalizes it to include a trailing slash, and the proxy URL
  // construction must tolerate that.
  process.env.OAUTH_ISSUER = 'https://netlify-mcp.netlify.app';
  process.env.JWE_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';

  // Import after the env is set so module state picks up the test values.
  const { deploySiteRemotelyDomainTool } = await import('./deploy-site.ts');

  const request = new Request('https://netlify-mcp.netlify.app/mcp', {
    headers: { Authorization: 'Bearer nfp_test_token' },
  });
  const result = await deploySiteRemotelyDomainTool.cb({ siteId: 'site-123' }, { request });

  const proxyUrl = /--proxy-path "([^"]+)"/.exec(result)?.[1];
  assert.ok(proxyUrl, `no --proxy-path in tool output: ${result}`);
  assert.ok(
    proxyUrl.startsWith('https://netlify-mcp.netlify.app/proxy/'),
    `proxy URL must hit the /proxy/:token/* route, got: ${proxyUrl}`,
  );
});

test('deploy-site rejects a missing deploy directory instead of crashing the server', async () => {
  const { zipAndBuild } = await import('./deploy-site.ts');
  const parent = await mkdtemp(path.join(tmpdir(), 'netlify-mcp-deploy-'));
  try {
    // If the write-stream error went unhandled, the test process itself would
    // exit here with an uncaught ENOENT rather than reaching the assertion.
    await assert.rejects(
      zipAndBuild({ deployDirectory: path.join(parent, 'does-not-exist'), siteId: 'site-123' }),
      /Failed to deploy site: .*ENOENT/,
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
