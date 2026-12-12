/**
 * A minimal 2026-07-28 MCP client for route tests: every request carries the
 * per-request `_meta` and the `MCP-Protocol-Version`, `Mcp-Method` and
 * `Mcp-Name` headers exactly as the Streamable HTTP binding requires, and any
 * of them can be overridden to exercise a refusal.
 */
import { action } from "~/routes/api.mcp";

export const MODERN = "2026-07-28";

export interface ModernCallOptions {
  headers?: Record<string, string | null>;
  meta?: Record<string, unknown> | null;
  id?: number | string;
}

export function modernMeta(version = MODERN): Record<string, unknown> {
  return {
    "io.modelcontextprotocol/protocolVersion": version,
    "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
}

export async function postRaw(env: Record<string, unknown>, body: string, headers: Record<string, string | null> = {}) {
  const all = new Headers({ "Content-Type": "application/json", Accept: "application/json, text/event-stream" });
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) all.delete(name);
    else all.set(name, value);
  }
  const response = (await action({
    request: new Request("https://skillx.sh/api/mcp", { method: "POST", headers: all, body }),
    context: { cloudflare: { env } },
  } as never)) as Response;
  const text = await response.text();
  return { status: response.status, json: text ? (JSON.parse(text) as Record<string, any>) : null };
}

export function modernCall(env: Record<string, unknown>, method: string, params: Record<string, unknown> = {}, options: ModernCallOptions = {}) {
  const meta = options.meta === undefined ? modernMeta() : options.meta;
  const body = { jsonrpc: "2.0", id: options.id ?? 1, method, params: meta === null ? params : { ...params, _meta: meta } };
  const source = params.name ?? params.uri;
  const headers: Record<string, string | null> = {
    "MCP-Protocol-Version": MODERN,
    "Mcp-Method": method,
    ...(typeof source === "string" ? { "Mcp-Name": source } : {}),
    ...options.headers,
  };
  return postRaw(env, JSON.stringify(body), headers);
}
