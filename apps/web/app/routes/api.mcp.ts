/**
 * Remote read-only MCP server, dual-era on one URL.
 *
 * `POST /api/mcp` speaks JSON-RPC 2.0 over Streamable HTTP in two explicitly
 * separated contracts (`lib/mcp/modern-protocol.ts` selects one per request):
 *   - 2025-06-18 (legacy): `initialize`, `notifications/initialized`,
 *     `tools/list`, `tools/call`. Selected by `initialize`, or by a request
 *     that carries no per-request `_meta` and no modern
 *     `MCP-Protocol-Version` header. Unchanged for existing clients.
 *   - 2026-07-28 (modern): stateless requests with `_meta` and the
 *     `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers, served by
 *     `lib/mcp/modern-dispatch.ts`: `server/discover`, `tools/*`,
 *     `resources/list`, `resources/read` and the Skills extension
 *     (`skills/list`, `skills/get`).
 * Everything else is answered with `method not found` rather than being
 * stubbed, so a client can see exactly what this server does.
 *
 * Protocol rules enforced here rather than in the tool layer:
 *   - a request with no `id` is a notification and is answered with 202 and no
 *     body; replying to one is a protocol violation.
 *   - every tool except `get_kit` runs as the anonymous viewer, and for them the
 *     request's session or API key is never read (`lib/mcp/tool-call.ts`); the
 *     Skills and Resources methods never read credentials at all.
 *   - the tool handlers are thin adapters over the same executors as the HTTP
 *     API and the CLI, so MCP cannot drift from them.
 *
 * Both eras: a request whose `Origin` header is present and not this origin is
 * refused with 403 before anything else (Streamable HTTP requires Origin
 * validation on all incoming connections; a missing Origin is allowed).
 *
 * Cost guards: a body above `MAX_MCP_BODY_BYTES` is refused with 413 before it
 * is parsed, and every request is counted per client IP on the existing
 * `RELEASE_READ_LIMITER` binding (under its own `mcp:` key, so it does not
 * share a bucket with release reads). Like the release read API, a missing or
 * failing binding lets the request through: the limit protects cost, not
 * confidentiality.
 */

import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { checkReleaseRateLimit, rateLimitCaller } from "~/lib/releases/release-rate-limit";
import { readBoundedBody, MAX_MCP_BODY_BYTES } from "~/lib/mcp/request-body";
import { TOOL_DEFINITIONS } from "~/lib/mcp/tools";
import { runToolCall } from "~/lib/mcp/tool-call";
import { headerEra, originAllowed, selectEra, unknownIdError, validateModernRequest } from "~/lib/mcp/modern-protocol";
import { dispatchModern } from "~/lib/mcp/modern-dispatch";
import {
  MCP_PROTOCOL_VERSION,
  RPC,
  SERVER_INSTRUCTIONS,
  SERVER_NAME,
  SERVER_VERSION,
  isNotification,
  normalizeId,
  parseRequest,
  rpcError,
  rpcResult,
} from "~/lib/mcp/protocol";

/**
 * No CORS headers on purpose. MCP clients are not browsers, and the WebMCP layer
 * (task 8) runs in-page on this same origin, so nothing in scope needs
 * cross-origin access. Opening it up would only widen the surface, and a
 * wildcard with `Allow-Credentials` is exactly the mistake worth not making
 * later, so this endpoint stays same-origin.
 */
const JSON_HEADERS = { "Content-Type": "application/json" };

export async function action({ request, context }: ActionFunctionArgs) {
  const env = context.cloudflare.env as Env;
  // Answers given before the body is read carry no request id: legacy keeps `id: null`, modern omits it.
  const early = headerEra(request);
  const fail = (status: number, code: number, message: string, data?: unknown, headers: Record<string, string> = {}) =>
    Response.json(unknownIdError(early, code, message, data), { status, headers: { ...JSON_HEADERS, ...headers } });

  // Both eras: a present Origin must be this origin (DNS rebinding); a missing one is allowed.
  if (!originAllowed(request)) return fail(403, RPC.invalidRequest, "Origin not allowed");

  const limit = await checkReleaseRateLimit(env.RELEASE_READ_LIMITER, `mcp:${rateLimitCaller(request, null)}`);
  if (!limit.allowed) {
    return fail(429, RPC.rateLimited, "Too many requests", undefined, { "Retry-After": String(limit.retryAfterSeconds) });
  }

  const body = await readBoundedBody(request);
  if (!body.ok) {
    return body.reason === "too_large"
      ? fail(413, RPC.invalidRequest, "Request body too large", { maxBytes: MAX_MCP_BODY_BYTES })
      : fail(400, RPC.parseError, "Could not read request body");
  }

  const parsed = parseRequest(body.text);
  if ("failure" in parsed) {
    const { failure } = parsed;
    const answer = early === "modern" && failure.id === null ? { jsonrpc: failure.jsonrpc, error: failure.error } : failure;
    return Response.json(answer, { status: 400, headers: JSON_HEADERS });
  }

  const { request: rpc } = parsed;
  const id = normalizeId(rpc.id);

  // A notification is never answered. `initialized` is the only one defined here.
  if (isNotification(rpc)) {
    return new Response(null, { status: 202, headers: JSON_HEADERS });
  }

  if (selectEra(request, rpc) === "modern") {
    // 2026-07-28 ids are strings or numbers; anything else has no id to echo.
    if (id === null) return Response.json(unknownIdError("modern", RPC.invalidRequest, "id must be a string or a number"), { status: 400, headers: JSON_HEADERS });
    const rejection = validateModernRequest(request, rpc, id);
    if (rejection !== null) return Response.json(rejection.body, { status: rejection.status, headers: JSON_HEADERS });
    return dispatchModern(request, env, rpc, id);
  }

  switch (rpc.method) {
    case "initialize":
      return Response.json(
        rpcResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: SERVER_INSTRUCTIONS,
        }),
        { headers: JSON_HEADERS },
      );

    case "tools/list":
      return Response.json(
        rpcResult(id, { tools: TOOL_DEFINITIONS }),
        { headers: JSON_HEADERS },
      );

    case "tools/call": {
      const outcome = await runToolCall(request, env, rpc.params);
      if ("invalid" in outcome) {
        return Response.json(rpcError(id, RPC.invalidParams, outcome.invalid), { headers: JSON_HEADERS });
      }
      return Response.json(rpcResult(id, outcome.result), { headers: JSON_HEADERS });
    }

    default:
      return Response.json(
        rpcError(id, RPC.methodNotFound, "Method not found", {
          supportedMethods: ["initialize", "tools/list", "tools/call"],
        }),
        { status: 404, headers: JSON_HEADERS },
      );
  }
}

/**
 * This server does not open a server-initiated SSE stream, so GET is refused with
 * the reason instead of returning an empty 200 that a client would wait on.
 */
export function loader(_args: LoaderFunctionArgs) {
  return Response.json(
    {
      error: "This MCP endpoint is POST-only and does not open a server-sent event stream.",
      transport: "streamable-http",
      protocolVersion: MCP_PROTOCOL_VERSION,
    },
    { status: 405, headers: { ...JSON_HEADERS, Allow: "POST" } },
  );
}
