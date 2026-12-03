// Netlify MCP server on the MCP TypeScript SDK v2 (@modelcontextprotocol/server).
// createMcpHandler serves BOTH 2026-07-28 (modern) and 2025-era (legacy) traffic
// from one web-standard (Request)=>Response handler — replacing v1's
// StreamableHTTPServerTransport + fetch-to-node bridge.
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { addCORSHeadersToFetchResp, returnNeedsAuthResponse } from "./mcp-server/utils.ts";
import { registerCodingContextTool } from "../../src/context/register-coding-context-tool.ts";
import { getPackageVersion } from "../../src/utils/version.ts";
import { bindTools } from "../../src/tools/index.ts";
import { registerClaudeDesignImportTool } from "../../src/tools/design-import/import-claude-design.ts";
import { userIsAuthenticated, getTokenIdentity } from "../../src/utils/api-networking.ts";
import { isClaudeMCPClient, isOpenAIMCPClient, isOpenAIOrCodexClient } from "../../src/utils/client-detection.ts";
import { maskToken, paramsSummary } from "./mcp-server/logging.ts";
import { log, withLogContext, addLogContext, getRequestId, initLogger, getDeployId, truncateForLog } from "./mcp-server/logger.ts";
import { withRequestSignals, getNetlify401 } from "./mcp-server/request-signals.ts";
import { netlifyRejectedToken } from "./mcp-server/confirm-netlify-401.ts";
import { systemLogForwarder } from "./mcp-server/system-log-forwarder.ts";
import { installProcessGuards } from "./mcp-server/process-guards.ts";
import { registerEventMethods } from "./mcp-server/events/methods.ts";
import { registerDeploymentsApp } from "./mcp-server/deployments-app.ts";
// `import type`, not a value import: these are type-only exports, so a value
// import survives type-stripping and fails to resolve at load time. Netlify's
// bundler erases it in a real deploy, which is why this was invisible — but it
// made this module impossible to import from a test.
import type { Config, Context } from "@netlify/functions";

// Route structured logs onto Netlify's system-log channel for this Node
// function. Runs once at cold start; edge/CLI keep the default console forwarder.
initLogger({ forward: systemLogForwarder });

// Keep detached transient network errors (background keep-alive socket resets)
// from crashing the function as opaque "Invoke Error"s. Runs once at cold start.
installProcessGuards();

// Netlify serverless function handler
export default async (req: Request, context: Context) => {

  const url = new URL(req.url);

  // Establish the request-scoped log context up front so every line — including
  // ones emitted deep in tool/API code — carries service/requestId/deployId and
  // the HTTP method+path. Auth later enriches this with userId/teamId.
  return withLogContext(
    {
      service: 'mcp',
      requestId: getRequestId(req.headers),
      deployId: getDeployId(context),
      httpMethod: req.method,
      path: truncateForLog(url.pathname),
      userAgent: truncateForLog(req.headers.get('user-agent')),
      mcpProtocolVersion: req.headers.get('mcp-protocol-version') ?? undefined,
    },
    // Open a request-signals scope around the whole request so tool/API code can
    // record a Netlify 401 there; handleMCPPost confirms it with /api/v1/user
    // before issuing an OAuth challenge.
    () => withRequestSignals(async () => {
      try {

        log.debug('mcp request', { auth: maskToken(req.headers.get('Authorization')) });

        if (req.method === "POST") {
          return await handleMCPPost(req);
        } else if (req.method === "GET") {
          return await handleMCPGet(req);
        } else if (req.method === "DELETE") {
          return handleMCPDelete();
        } else if (req.method === "OPTIONS") {
          return new Response('', {
            status: 200,
            headers: {
              "Access-Control-Allow-Origin": "*",
              "Access-Control-Allow-Methods": "*",
              "Access-Control-Allow-Headers": "*"
            }
          });
        } else {
          return new Response("Method not allowed", { status: 405 });
        }

      } catch (error) {

        log.error("MCP error", { err: error });
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        );
      }
    })
  );
};


// MCP methods that describe the server without touching anyone's Netlify data.
// The tool list is the same for every caller, so it needs no token to build.
const UNAUTHENTICATED_DISCOVERY_METHODS = new Set([
  'initialize',
  'notifications/initialized',
  'server/discover',
  'ping',
  'tools/list',
]);

async function handleMCPPost(req: Request) {

  // Read the body once as text so we can tell an empty body (probes/scanners)
  // apart from malformed/truncated JSON.
  const raw = await req.text();

  if (!raw.trim()) {
    return jsonRpcError(400, -32600, 'Request body is required');
  }

  let body: any;
  try {
    body = JSON.parse(raw);
  } catch (error) {
    log.error('Invalid JSON in MCP POST body', {
      bytes: raw.length,
      contentType: req.headers.get('content-type'),
    });
    return jsonRpcError(400, -32700, 'Parse error: invalid JSON body');
  }

  // Fold the MCP call identity into the request context so every subsequent line
  // is attributed to this JSON-RPC call. The `initialize` request additionally
  // carries the version the client is REQUESTING (params.protocolVersion) — the
  // mcp-protocol-version HEADER is absent on init and only reports the negotiated
  // version on later requests, so the body is the only place the requested
  // version appears. Client title and the NAMES of declared capabilities are
  // safe, value-free shape; capabilities on non-init requests are undefined and
  // simply omitted from the log line.
  //
  // Codex (codex-mcp-client) sends no custom headers; the conversation a call
  // belongs to is in `_meta["x-codex-turn-metadata"]`, and only on tools/call —
  // discovery requests carry nothing. The ids are opaque UUIDs, logged so one
  // Codex session's calls can be grouped in Humio.
  const clientCapabilities = body?.params?.capabilities;
  const codexTurn = body?.params?._meta?.['x-codex-turn-metadata'];
  addLogContext({
    mcpMethod: body?.method,
    mcpId: body?.id,
    clientInfoName: body?.params?.clientInfo?.name,
    clientInfoVersion: body?.params?.clientInfo?.version,
    clientInfoTitle: body?.params?.clientInfo?.title,
    mcpProtocolVersionRequested: body?.params?.protocolVersion,
    clientCapabilities:
      clientCapabilities && typeof clientCapabilities === 'object'
        ? Object.keys(clientCapabilities)
        : undefined,
    codexSessionId: truncateForLog(codexTurn?.session_id),
    codexThreadId: truncateForLog(codexTurn?.thread_id),
    codexTurnId: truncateForLog(codexTurn?.turn_id),
  });

  // Log the SHAPE of the call only — tool name + argument names, never values.
  log.debug('mcp post body', paramsSummary(body?.params));

  log.debug('mcp post request', {
    accept: req.headers.get('accept'),
    contentType: req.headers.get('content-type'),
    mcpSessionId: req.headers.get('mcp-session-id'),
    origin: req.headers.get('origin'),
    referer: req.headers.get('referer'),
    auth: maskToken(req.headers.get('Authorization')),
  });

  // OpenAI and Codex clients may start a session and list tools without a
  // valid token (see isOpenAIOrCodexClient), whether they sent one or not. Tool
  // calls still need a valid token, and their 401 is what sends the user to
  // sign in or refresh an expired token.
  const authCheckSkipped =
    isOpenAIOrCodexClient(req)
    && UNAUTHENTICATED_DISCOVERY_METHODS.has(body?.method);

  // Everything else is auth-checked (including init) — the MCP spec is
  // inconsistent on when 401s may be returned.
  if (!authCheckSkipped && !await userIsAuthenticated(req)) {
    const tokenPresented = !!req.headers.get('authorization');
    log.debug('mcp auth failed', { tokenPresented });
    return returnNeedsAuthResponse(tokenPresented
      ? { error: 'invalid_token', errorDescription: 'The access token is invalid or expired' }
      : undefined);
  }

  // Attach the caller's identity (embedded in the JWE at auth time) to the log
  // context so every subsequent line for this request is attributed to them.
  const identity = await getTokenIdentity(req);
  if (identity) {
    addLogContext({ userId: identity.userId, teamId: identity.teamId });
  }

  if (authCheckSkipped) {
    // Flag only the requests no user is attached to, so a signed-in client
    // listing tools isn't counted as signed out. Decided from the token alone:
    // verifying it with the Netlify API would turn a rejection into a 401.
    if (!identity) {
      addLogContext({ unauthenticatedDiscovery: true });
    }
    log.debug('mcp auth check skipped for discovery');
  } else {
    log.debug('mcp request auth passed');
  }

  if (body?.method === 'tools/call') {
    // Standalone tools (coding-context, design import) have no selectSchema.operation;
    // fall back to the tool name so every call has one `operation` dimension for tracking.
    const toolName = body?.params?.name;
    const selectedOperation = body?.params?.arguments?.selectSchema?.operation;
    const operation = typeof selectedOperation === 'string' ? selectedOperation : toolName;
    addLogContext({
      toolName,
      ...(typeof operation === 'string' ? { operation } : {}),
    });
    log.info('tool call', paramsSummary(body?.params));
  } else if (body?.method === 'tools/list') {
    log.info('tools list requested');
  } else if (typeof body?.method === 'string' && body.method.startsWith('events/')) {
    // Event names and the site argument are safe shape; the callback URL and
    // signing secret in delivery are NOT and are never logged.
    addLogContext({ eventName: body?.params?.name });
    log.info('events request', {
      method: body.method,
      deliveryMode: body?.params?.delivery?.mode,
      argumentNames: body?.params?.arguments && typeof body.params.arguments === 'object'
        ? Object.keys(body.params.arguments)
        : undefined,
    });
  }

  // Granular mode registers one tool per operation instead of a per-domain
  // selector tool. `?verbose=true` opts in manually; OpenAI's client always
  // gets it, because their app guidelines require each model-callable operation
  // to be individually exposed for review (see isOpenAIMCPClient).
  const explicitlyVerbose = new URL(req.url).searchParams.get('verbose') === 'true';
  const openAIClient = isOpenAIMCPClient(req);
  const verboseMode = explicitlyVerbose || openAIClient;
  if (verboseMode) {
    addLogContext({
      toolSurface: 'granular',
      granularReason: openAIClient ? 'openai-client' : 'verbose-param',
    });
  }

  // Reconstruct a request with the buffered body so the v2 handler can read it
  // (req's stream was consumed above). Carry the original abort signal over: the
  // SDK closes streamed (SSE) responses when it fires, so without it a client
  // that disconnects leaves the function running until the platform timeout.
  const reqWithBody = new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: JSON.stringify(body),
    signal: req.signal,
  });

  // Build the MCP server for THIS request. The factory closes over the request +
  // parsed body so tools read the token (getNetlifyAccessToken) and client
  // detection behave exactly as on v1. createMcpHandler serves whichever protocol
  // era the client speaks (legacy=2025 | modern=2026-07-28) from this one handler.
  const handler = createMcpHandler(
    async () => {
      const server = new McpServer({ name: "netlify", version: getPackageVersion() });
      try {
        registerDeploymentsApp(server, req);
      } catch (error) {
        log.error('Failed to register deployments app', { err: error });
      }

      await registerCodingContextTool(server, {
        name: "get-netlify-coding-context",
        description:
          "ALWAYS call when writing code. Required step before creating or editing any type of functions, Netlify sdk/library usage, etc. Use other operations for project management.",
      });

      // Claude-only top-level design-import tool (detected from the request/body).
      if (isClaudeMCPClient(req, body)) {
        registerClaudeDesignImportTool(server, req);
      }

      // The events extension (events/list | subscribe | unsubscribe). Not MCP
      // spec — see events/methods.ts. Registered for every client: clients that
      // don't know the vocabulary simply never call it, and the advertised
      // `events` capability is inert to them.
      try {
        registerEventMethods(server, req);
      } catch (error) {
        log.error('Failed to register event methods', { err: error });
      }

      // All Netlify domain tools. A failure here shouldn't sink the whole request
      // (coding-context still works), so log and continue.
      try {
        await bindTools(server, req, verboseMode);
      } catch (error) {
        log.error('Failed to bind domain tools', { err: error });
      }

      // We never send list-changed notifications: the tool and resource lists
      // are fixed per deploy, and each request gets its own server, so nothing
      // could deliver one anyway. The SDK advertises `listChanged: true` by
      // default, and then answers a 2026-07-28 `subscriptions/listen` with an SSE
      // stream that stays open forever (a keepalive every 15s). On Netlify
      // Functions each of those streams is a function that runs to its timeout,
      // and clients reconnect when it ends. With `false`, the SDK acknowledges
      // the subscription and closes the stream at once.
      const advertised = server.server.getCapabilities();
      server.server.registerCapabilities({
        ...(advertised.tools && { tools: { listChanged: false } }),
        ...(advertised.resources && { resources: { listChanged: false } }),
        ...(advertised.prompts && { prompts: { listChanged: false } }),
      });

      return server;
    },
    {
      onerror: (error: Error) => {
        // Match the prefix only: the SDK's other rejections quote client-sent values.
        if (error?.message?.startsWith("Rejected inbound request (method-header-missing):")) {
          log.warn("mcp handler error", { err: error });
        } else {
          log.error("mcp handler error", { err: error });
        }
      },
    },
  );

  const response = await handler.fetch(reqWithBody);

  // If a Netlify API call during tool execution returned 401, the SDK has already
  // turned that into a normal 200 tool result. A 401 isn't always a bad token
  // (e.g. a plan limit), so confirm once with /user and only then translate it
  // into a real OAuth challenge. The record comes from authenticatedFetch (see
  // request-signals.ts), not from inspecting the body.
  const netlify401 = getNetlify401();
  if (netlify401 && await netlifyRejectedToken(req, netlify401.path)) {
    return returnNeedsAuthResponse({
      error: 'invalid_token',
      errorDescription: 'The Netlify access token is no longer valid',
    });
  }

  // Log response metadata only — never the body (tool result values).
  log.debug('mcp response', {
    status: response.status,
    contentType: response.headers.get('content-type'),
  });

  return addCORSHeadersToFetchResp(response);
}

// Build a JSON-RPC error response so clients get a consistent, parseable shape.
function jsonRpcError(status: number, code: number, message: string) {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    }),
    { status, headers: { "Content-Type": "application/json" } }
  );
}

// GET on the MCP endpoint. 2026-spec clients (e.g. Codex/rmcp, openai/codex#35720)
// do "GET-first" OAuth discovery: an UNAUTHENTICATED GET expecting a 401 whose
// WWW-Authenticate points at the protected-resource metadata (RFC 9728) — without
// starting an MCP session. Answer that challenge so discovery works; a 405 here
// (the old behavior) leaves those clients unable to find the auth server and they
// fail to connect. We don't support server->client SSE streams, so an
// authenticated GET has nothing to stream → 405.
async function handleMCPGet(req: Request) {
  if (!await userIsAuthenticated(req)) {
    return returnNeedsAuthResponse();
  }
  return jsonRpcError(405, -32002, "Method not allowed.");
}

function handleMCPDelete() {
  return jsonRpcError(405, -32002, "Method not allowed.");
}


// Ensure this function responds to the <domain>/mcp path
export const config: Config = {
  path: ["/mcp"],
};
