/**
 * `/api/mcp` as a dual-era endpoint: 2026-07-28 framing (per-request `_meta`,
 * required headers, version errors, `server/discover`) next to the unchanged
 * 2025-06-18 handshake contract, with no request ever served under a mix of
 * the two.
 */
import { describe, expect, it } from "vitest";
import { MODERN, modernCall, modernMeta, postRaw } from "./mcp-modern-helpers";
import { MCP_PROTOCOL_VERSION } from "~/lib/mcp/protocol";

const OFF = {};
const SKILLS_ON = { SKILLX_RELEASES_API: "1" };
const SERVER_INFO = { "io.modelcontextprotocol/serverInfo": { name: "skillx", version: expect.any(String) } };

describe("server/discover", () => {
  it("advertises 2026-07-28 (and the initialize-only 2025-06-18), tools, resources and the Skills extension with caching hints", async () => {
    const { status, json } = await modernCall(SKILLS_ON, "server/discover");
    expect(status).toBe(200);
    expect(json!.result).toMatchObject({
      resultType: "complete",
      supportedVersions: [MODERN, "2025-06-18"],
      capabilities: { tools: {}, resources: {}, extensions: { "io.modelcontextprotocol/skills": {} } },
      ttlMs: expect.any(Number),
      cacheScope: "public",
      _meta: SERVER_INFO,
    });
    // Directory reads and Tasks are not implemented, so neither is advertised.
    expect(json!.result.capabilities.extensions["io.modelcontextprotocol/skills"].directoryRead).toBeUndefined();
    expect(json!.result.capabilities.extensions["io.modelcontextprotocol/tasks"]).toBeUndefined();
    expect(json!.result.instructions).toContain("skill://");
  });

  it("advertises tools only, and refuses the Skills methods, while the release API is off", async () => {
    const { json } = await modernCall(OFF, "server/discover");
    expect(json!.result.capabilities).toEqual({ tools: {} });
    for (const method of ["skills/list", "resources/list"]) {
      const refused = await modernCall(OFF, method);
      expect(refused.status, method).toBe(404);
      expect(refused.json!.error.code).toBe(-32601);
    }
  });
});

describe("modern request validation", () => {
  it("answers an unsupported version with -32022 and the supported list", async () => {
    const { status, json } = await modernCall(SKILLS_ON, "server/discover", {}, { meta: modernMeta("1900-01-01"), headers: { "MCP-Protocol-Version": "1900-01-01" } });
    expect(status).toBe(400);
    expect(json!.error).toEqual({ code: -32022, message: "Unsupported protocol version", data: { supported: [MODERN, "2025-06-18"], requested: "1900-01-01" } });
  });

  it("refuses a modern header without per-request _meta as invalid params", async () => {
    const { status, json } = await modernCall(SKILLS_ON, "tools/list", {}, { meta: null });
    expect(status).toBe(400);
    expect(json!.error.code).toBe(-32602);
  });

  it("refuses _meta without clientCapabilities", async () => {
    const meta = modernMeta();
    delete meta["io.modelcontextprotocol/clientCapabilities"];
    const { status, json } = await modernCall(SKILLS_ON, "tools/list", {}, { meta });
    expect(status).toBe(400);
    expect(json!.error.code).toBe(-32602);
  });

  it.each([
    ["missing MCP-Protocol-Version", { "MCP-Protocol-Version": null }],
    ["MCP-Protocol-Version differing from _meta", { "MCP-Protocol-Version": "2026-07-29" }],
    ["missing Mcp-Method", { "Mcp-Method": null }],
    ["Mcp-Method differing from the body", { "Mcp-Method": "skills/list" }],
  ])("answers %s with 400 HeaderMismatch", async (_label, headers) => {
    const { status, json } = await modernCall(SKILLS_ON, "tools/list", {}, { headers });
    expect(status).toBe(400);
    expect(json!.error.code).toBe(-32020);
  });

  it("requires Mcp-Name on tools/call and resources/read, and compares it with the body", async () => {
    const missing = await modernCall(SKILLS_ON, "tools/call", { name: "nope", arguments: {} }, { headers: { "Mcp-Name": null } });
    const differs = await modernCall(SKILLS_ON, "resources/read", { uri: "skill://a/b/1.0.0/c/SKILL.md" }, { headers: { "Mcp-Name": "skill://other" } });
    expect([missing.status, missing.json!.error.code]).toEqual([400, -32020]);
    expect([differs.status, differs.json!.error.code]).toEqual([400, -32020]);
  });

  it("decodes a base64-sentinel Mcp-Name before comparing it", async () => {
    const name = "nope";
    const encoded = `=?base64?${btoa(name)}?=`;
    const { status, json } = await modernCall(SKILLS_ON, "tools/call", { name, arguments: {} }, { headers: { "Mcp-Name": encoded } });
    expect(status).toBe(200);
    expect(json!.result.isError).toBe(true);
  });

  it("refuses a foreign Origin with 403 and no id, and allows this origin", async () => {
    const { status, json } = await modernCall(SKILLS_ON, "tools/list", {}, { headers: { Origin: "https://evil.example" } });
    expect(status).toBe(403);
    expect(json).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: "Origin not allowed" } });
    const same = await modernCall(SKILLS_ON, "tools/list", {}, { headers: { Origin: "https://skillx.sh" } });
    expect(same.status).toBe(200);
  });

  it("answers a rate-limit refusal with 429, Retry-After and the application code -31029, no id", async () => {
    const limiter = { limit: async () => ({ success: false }) };
    const { status, json } = await modernCall({ ...SKILLS_ON, RELEASE_READ_LIMITER: limiter }, "tools/list");
    expect(status).toBe(429);
    expect(json).toEqual({ jsonrpc: "2.0", error: { code: -31029, message: "Too many requests" } });
  });

  it("answers an oversized body with 413 and a malformed body with -32700, both without id", async () => {
    const big = await postRaw(SKILLS_ON, `{"pad":"${"x".repeat(70 * 1024)}"}`, { "MCP-Protocol-Version": MODERN });
    expect(big.status).toBe(413);
    expect(big.json).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: "Request body too large", data: { maxBytes: 64 * 1024 } } });
    const garbled = await postRaw(SKILLS_ON, "{not json", { "MCP-Protocol-Version": MODERN });
    expect(garbled.status).toBe(400);
    expect(garbled.json).toEqual({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" } });
  });

  it("refuses an id that is neither a string nor a number without echoing it", async () => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: { x: 1 }, method: "tools/list", params: { _meta: modernMeta() } });
    const { status, json } = await postRaw(SKILLS_ON, body, { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/list" });
    expect(status).toBe(400);
    expect(json).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: "id must be a string or a number" } });
  });

  it("answers an unimplemented method with 404 and -32601, and never answers the removed ping", async () => {
    for (const method of ["tasks/get", "subscriptions/listen", "resources/directory/read", "ping"]) {
      const { status, json } = await modernCall(SKILLS_ON, method);
      expect(status, method).toBe(404);
      expect(json!.error.code).toBe(-32601);
    }
  });
});

describe("modern tools", () => {
  it("lists the same tools as the legacy contract, with resultType and caching hints", async () => {
    const modern = await modernCall(SKILLS_ON, "tools/list");
    const legacy = await postRaw(SKILLS_ON, '{"jsonrpc":"2.0","id":2,"method":"tools/list"}');
    expect(modern.json!.result).toMatchObject({ resultType: "complete", ttlMs: expect.any(Number), cacheScope: "public", _meta: SERVER_INFO });
    expect(modern.json!.result.tools).toEqual(legacy.json!.result.tools);
  });

  it("returns a tool failure as a complete result with isError", async () => {
    const { status, json } = await modernCall(SKILLS_ON, "tools/call", { name: "nope", arguments: {} });
    expect(status).toBe(200);
    expect(json!.result).toMatchObject({ resultType: "complete", isError: true });
  });
});

describe("legacy 2025-06-18 contract is unchanged", () => {
  it("still answers initialize with 2025-06-18 and no modern fields, even with a modern header", async () => {
    const { json } = await postRaw(SKILLS_ON, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}', { "MCP-Protocol-Version": MODERN });
    expect(json!.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(json!.result.resultType).toBeUndefined();
    expect(json!.result.capabilities).toEqual({ tools: { listChanged: false } });
  });

  it("serves a legacy-header request without _meta under the legacy contract", async () => {
    const { status, json } = await postRaw(SKILLS_ON, '{"jsonrpc":"2.0","id":2,"method":"tools/list"}', { "MCP-Protocol-Version": "2025-06-18" });
    expect(status).toBe(200);
    expect(json!.result.resultType).toBeUndefined();
    expect(json!.result.ttlMs).toBeUndefined();
  });

  it("refuses a foreign Origin on legacy requests too, keeping id: null, and allows a missing Origin", async () => {
    const foreign = await postRaw(SKILLS_ON, '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}', { Origin: "https://evil.example" });
    expect(foreign.status).toBe(403);
    expect(foreign.json).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Origin not allowed" } });
    const none = await postRaw(SKILLS_ON, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}', { Origin: null });
    expect(none.status).toBe(200);
  });

  it("keeps id: null and the shared -31029 code on a legacy 429", async () => {
    const limiter = { limit: async () => ({ success: false }) };
    const { status, json } = await postRaw({ ...SKILLS_ON, RELEASE_READ_LIMITER: limiter }, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
    expect(status).toBe(429);
    expect(json).toEqual({ jsonrpc: "2.0", id: null, error: { code: -31029, message: "Too many requests" } });
  });

  it("never exposes a modern method to a legacy request", async () => {
    for (const method of ["server/discover", "skills/list", "resources/read"]) {
      const { status, json } = await postRaw(SKILLS_ON, JSON.stringify({ jsonrpc: "2.0", id: 3, method }), { "MCP-Protocol-Version": "2025-06-18" });
      expect(status, method).toBe(404);
      expect(json!.error.data.supportedMethods).toEqual(["initialize", "tools/list", "tools/call"]);
    }
  });
});
