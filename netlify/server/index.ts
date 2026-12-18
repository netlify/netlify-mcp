// Netlify Server entry. It serves the paths the v2 functions declare by calling
// their handlers, so a request runs the same code on either. The routes below,
// the [server] paths in netlify.toml and each function's `config.path` have to
// stay in step.
import type { Context } from "@netlify/functions";
import { onHealthCheck } from "@netlify/server";
import eventsRelay from "../functions/events-relay.ts";
import mcp from "../functions/mcp.ts";
import serverCard from "../functions/server-card.ts";
import { createConcurrencyTracker } from "./concurrency.ts";

const SERVER_CARD_PATHS = new Set(["/mcp/server-card", "/.well-known/mcp/server-card.json"]);

const concurrency = createConcurrencyTracker();

// MCP_TARGET_CONCURRENCY is the number of requests in progress at which an
// instance reports itself fully utilized. A request counts until its handler
// returns, not until its body has streamed.
const targetConcurrency = Number(process.env.MCP_TARGET_CONCURRENCY);

if (targetConcurrency > 0) {
  onHealthCheck(() => ({
    utilization: { concurrency: Math.min(1, concurrency.read() / targetConcurrency) },
  }));
}

const route = async (req: Request, context: Context): Promise<Response> => {
  const pathname = new URL(req.url).pathname.replace(/\/$/, "");

  if (SERVER_CARD_PATHS.has(pathname)) {
    return serverCard(req);
  }

  if (pathname === "/mcp") {
    return mcp(req, context);
  }

  if (pathname.startsWith("/events/relay/")) {
    return eventsRelay(req, context);
  }

  return new Response("Not found", { status: 404 });
};

export default (req: Request, context: Context): Promise<Response> =>
  concurrency.track(() => route(req, context));
