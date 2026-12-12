#!/usr/bin/env node
/**
 * Checks the live, read-only SkillX MCP server for the behavior the discovery
 * skill, the review test cases and the evals rely on. Read-only: it only calls
 * tools/list and read tools/call. Needs network access to https://skillx.sh.
 *
 * Usage: node tools/probe-live-catalog.mjs [--endpoint https://skillx.sh/api/mcp]
 */
const i = process.argv.indexOf("--endpoint");
const ENDPOINT = i > 0 ? process.argv[i + 1] : "https://skillx.sh/api/mcp";
let id = 0, failed = 0;

async function rpc(method, params) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}
async function call(name, args) {
  const result = await rpc("tools/call", { name, arguments: args });
  return JSON.parse(result.content[0].text);
}
function check(label, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` (${detail})` : ""}`);
}

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "skillx-chatgpt-probe", version: "1" } });
check("initialize answers with a protocol version", Boolean(init.protocolVersion), init.protocolVersion);

const { tools } = await rpc("tools/list", {});
const expected = ["search_packages", "get_package", "get_release", "check_compatibility", "prepare_install"];
check("tools the skill names are advertised", expected.every((n) => tools.some((t) => t.name === n)));
const unannotated = tools.filter((t) => !t.annotations || t.annotations.readOnlyHint !== true
  || t.annotations.destructiveHint !== false || typeof t.annotations.openWorldHint !== "boolean").map((t) => t.name);
check("every tool has explicit read-only annotations (submission requirement)", unannotated.length === 0, unannotated.join(", "));

const search = await call("search_packages", { query: "pull request code review", limit: 5 });
const top = search.results?.[0];
check("search returns ranked results with trust", Boolean(top?.trust?.scan && top?.trust?.origin));
check("search carries the popularity notice", (search.notices ?? []).some((n) => /popularity, not safety/.test(n)));
check("a catalog listing is reported as not pinned", top?.trust?.pinned === "unknown");

const noMatch = await call("search_packages", { query: "xqzv plorbnik wuggle", limit: 3 });
check("nonsense query still returns semantic neighbors (skill must judge relevance)", (noMatch.results ?? []).length > 0);

const filtered = await call("search_packages", { query: "code review", compatible: "chatgpt", limit: 3 });
check("a runtime filter explains an empty or short result", Boolean(filtered.compatibilityFilter) && (filtered.results.length > 0 || Boolean(filtered.note)));

const ambiguous = await call("search_packages", { query: "code review", limit: 30 });
const named = (ambiguous.results ?? []).filter((r) => r.name === "code-review").map((r) => r.slug);
check("the name code-review is shared by several listings", named.length >= 2, named.join(", "));

const missing = await call("get_package", { slug: "no-such-skill-xyz" });
check("unknown listing answers not_found", missing.found === false && missing.code === "not_found");

const privateRelease = await call("get_release", { package: "@acme/internal-deploy" });
check("private or unpublished package answers not_found with an explanation", privateRelease.code === "not_found" && Boolean(privateRelease.explanation));

const compat = await call("check_compatibility", { slug: top?.slug ?? "pipecat-ai-code-review", target: "codex" });
check("compatibility answers a status with reasons", typeof compat.status === "string" && Array.isArray(compat.reasons), compat.status);

console.log(`\n${failed} failing check(s) against ${ENDPOINT}`);
process.exit(failed ? 1 : 0);
