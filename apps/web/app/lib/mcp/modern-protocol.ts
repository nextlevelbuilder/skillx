/**
 * MCP 2026-07-28 ("modern") request framing for `/api/mcp`.
 *
 * The endpoint is dual-era: an `initialize` handshake, or a request with no
 * per-request `_meta` and no modern `MCP-Protocol-Version` header, keeps the
 * 2025-06-18 contract unchanged (`api.mcp.ts`). Everything else is served
 * statelessly under 2026-07-28, and the two wire contracts never mix: a modern
 * request gets modern results and modern errors only, and a legacy client never
 * sees a modern method.
 *
 * Spec: https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning
 * and .../basic/transports/streamable-http (Request Metadata, Server Validation).
 */

import { RPC, SERVER_NAME, SERVER_VERSION, rpcError, type JsonRpcId, type JsonRpcRequest } from "./protocol";

/** Revisions served per request with `_meta`. Legacy 2025-06-18 is reachable only through `initialize`. */
export const MODERN_PROTOCOL_VERSIONS = ["2026-07-28"] as const;

/**
 * Every revision this server supports, as `server/discover` and `-32022` name
 * them. The 2026-07-28 versioning page lists a legacy revision in its own
 * `supported` example: a dual-era client reads a legacy entry as "open with
 * `initialize`", which is how 2025-06-18 is served here.
 */
export const SUPPORTED_PROTOCOL_VERSIONS = [...MODERN_PROTOCOL_VERSIONS, "2025-06-18"] as const;

/** Handshake-era revisions; a request naming one in its header (and carrying no `_meta`) stays legacy. */
const LEGACY_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);

export const META = {
  protocolVersion: "io.modelcontextprotocol/protocolVersion",
  clientCapabilities: "io.modelcontextprotocol/clientCapabilities",
  serverInfo: "io.modelcontextprotocol/serverInfo",
} as const;

/** Error codes the 2026-07-28 specification reserves (-32020 to -32099). */
export const MODERN_RPC = {
  headerMismatch: -32020,
  unsupportedProtocolVersion: -32022,
} as const;

/** Methods whose `Mcp-Name` header is required: the source is `params.name` or `params.uri`. */
const NAMED_METHODS = new Set(["tools/call", "resources/read", "prompts/get"]);

export type ModernRejection = { status: number; body: ReturnType<typeof rpcError> };

const asObject = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export function requestMeta(rpc: JsonRpcRequest): Record<string, unknown> | null {
  return asObject(asObject(rpc.params)?._meta);
}

/**
 * Which contract serves this request. `initialize` is always legacy; a request
 * with a `_meta` protocol version, or a header naming a non-legacy version, is
 * modern; anything else (no header, or a legacy header) is legacy.
 */
export function selectEra(request: Request, rpc: JsonRpcRequest): "legacy" | "modern" {
  if (rpc.method === "initialize") return "legacy";
  if (requestMeta(rpc)?.[META.protocolVersion] !== undefined) return "modern";
  return headerEra(request);
}

/**
 * The era a request's `MCP-Protocol-Version` header names, for answers given
 * before the body is read (Origin, rate limit, body size, parse errors).
 * Modern clients always send the header.
 */
export function headerEra(request: Request): "legacy" | "modern" {
  const header = request.headers.get("MCP-Protocol-Version");
  return header === null || LEGACY_PROTOCOL_VERSIONS.has(header.trim()) ? "legacy" : "modern";
}

/**
 * Servers MUST validate `Origin` on all incoming connections (both eras): a
 * present Origin must be this server's own. A missing Origin (non-browser
 * clients) is allowed.
 */
export function originAllowed(request: Request): boolean {
  const origin = request.headers.get("Origin");
  return origin === null || origin === new URL(request.url).origin;
}

/**
 * An error body for a request whose `id` is unknown. 2026-07-28 makes `id`
 * optional on errors and omits it when there is none; the 2025-06-18 answer
 * keeps `id: null`, unchanged for existing clients.
 */
export function unknownIdError(era: "legacy" | "modern", code: number, message: string, data?: unknown) {
  const body = rpcError(null, code, message, data);
  return era === "legacy" ? body : { jsonrpc: body.jsonrpc, error: body.error };
}

/**
 * Decodes an `Mcp-Name` value. The `=?base64?...?=` sentinel carries UTF-8
 * bytes; a malformed sentinel is `null` (a header error, never a match).
 */
export function decodeHeaderValue(raw: string): string | null {
  if (!raw.startsWith("=?base64?") || !raw.endsWith("?=") || raw.length < 11) return raw;
  try {
    const binary = atob(raw.slice(9, -2));
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

const reject = (id: JsonRpcId, code: number, message: string, data?: unknown): ModernRejection => ({
  status: 400,
  body: rpcError(id, code, message, data),
});

/**
 * Per-request validation of a modern request, in the order the spec's error
 * table implies: required `_meta`, protocol-version header, supported version,
 * client capabilities, then the `Mcp-Method` / `Mcp-Name` mirrors. Returns the
 * rejection to send, or null when the request may be dispatched.
 */
export function validateModernRequest(request: Request, rpc: JsonRpcRequest, id: JsonRpcId): ModernRejection | null {
  const meta = requestMeta(rpc);
  const version = meta?.[META.protocolVersion];
  const header = request.headers.get("MCP-Protocol-Version");
  if (typeof version !== "string" || version.length === 0) {
    // A modern header with no per-request `_meta` is malformed; an unknown version is named first.
    if (header !== null && !(MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(header)) return unsupported(id, header);
    return reject(id, RPC.invalidParams, `params._meta["${META.protocolVersion}"] is required`);
  }
  if (header === null) return reject(id, MODERN_RPC.headerMismatch, "Header mismatch: MCP-Protocol-Version header is required");
  if (header !== version) return reject(id, MODERN_RPC.headerMismatch, "Header mismatch: MCP-Protocol-Version does not match _meta");
  if (!(MODERN_PROTOCOL_VERSIONS as readonly string[]).includes(version)) return unsupported(id, version);
  if (asObject(meta?.[META.clientCapabilities]) === null) {
    return reject(id, RPC.invalidParams, `params._meta["${META.clientCapabilities}"] is required`);
  }

  const method = request.headers.get("Mcp-Method");
  if (method === null) return reject(id, MODERN_RPC.headerMismatch, "Header mismatch: Mcp-Method header is required");
  if (method !== rpc.method) return reject(id, MODERN_RPC.headerMismatch, "Header mismatch: Mcp-Method does not match method");

  const params = asObject(rpc.params);
  const source = params?.name ?? params?.uri;
  const rawName = request.headers.get("Mcp-Name");
  if (rawName === null) {
    if (NAMED_METHODS.has(rpc.method as string)) return reject(id, MODERN_RPC.headerMismatch, "Header mismatch: Mcp-Name header is required");
    return null;
  }
  const name = decodeHeaderValue(rawName);
  if (name === null || name !== source) return reject(id, MODERN_RPC.headerMismatch, "Header mismatch: Mcp-Name does not match the request");
  return null;
}

function unsupported(id: JsonRpcId, requested: string): ModernRejection {
  return reject(id, MODERN_RPC.unsupportedProtocolVersion, "Unsupported protocol version", {
    supported: [...SUPPORTED_PROTOCOL_VERSIONS],
    requested,
  });
}

export type CacheScope = "public" | "private";
export interface CacheHint {
  ttlMs: number;
  cacheScope: CacheScope;
}

/** A modern `complete` result, identified with `serverInfo`, plus caching hints where the method is cacheable. */
export function completeResult(result: Record<string, unknown>, cache?: CacheHint) {
  return {
    resultType: "complete" as const,
    ...result,
    ...(cache ?? {}),
    _meta: { [META.serverInfo]: { name: SERVER_NAME, version: SERVER_VERSION } },
  };
}
