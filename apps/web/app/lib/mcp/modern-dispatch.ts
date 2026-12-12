/**
 * Dispatch of 2026-07-28 requests on `/api/mcp` (stateless, per-request
 * `_meta`; see `modern-protocol.ts` for era selection and validation).
 *
 * Implemented: `server/discover`, `tools/list`, `tools/call` and, while the
 * release API is on, `resources/list`, `resources/read` and the Skills
 * extension (`skills/list`, `skills/get`). `resources/directory/read` is not
 * implemented, so `directoryRead` is not advertised. No Tasks, no
 * `subscriptions/listen`, no `prompts`: an unimplemented method is `404` with
 * `-32601`, as the Streamable HTTP binding requires.
 */

import { releasesApiEnabled } from "~/lib/releases/release-limits";
import { RPC, SERVER_INSTRUCTIONS, rpcError, rpcResult, type JsonRpcId, type JsonRpcRequest } from "./protocol";
import { SUPPORTED_PROTOCOL_VERSIONS, completeResult, type CacheHint } from "./modern-protocol";
import { resourcesList, resourcesRead, skillsGet, skillsList, type MethodOutcome } from "./skills/skill-methods";
import { runToolCall } from "./tool-call";
import { TOOL_DEFINITIONS } from "./tools";

export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

/** Server identity and capabilities change only with a deploy. */
const STATIC_CACHE: CacheHint = { ttlMs: 3_600_000, cacheScope: "public" };

const SKILL_INSTRUCTIONS =
  " Skills (`skills/list`, `skills/get`, `resources/read`) are immutable registry releases addressed as " +
  "`skill://<publisher>/<package>/<version>/<name>/<file>`; every file is listed with its size and SHA-256, so verify " +
  "the bytes before use. Reading a SKILL.md is not activating or installing it.";

const SKILL_METHODS: Record<string, (env: Env, params: unknown) => Promise<MethodOutcome>> = {
  "skills/list": skillsList,
  "skills/get": skillsGet,
  "resources/list": resourcesList,
  "resources/read": resourcesRead,
};

const JSON_HEADERS = { "Content-Type": "application/json" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: JSON_HEADERS });

function discover(env: Env) {
  const skills = releasesApiEnabled(env);
  return completeResult(
    {
      supportedVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      capabilities: {
        tools: {},
        ...(skills ? { resources: {}, extensions: { [SKILLS_EXTENSION]: {} } } : {}),
      },
      instructions: SERVER_INSTRUCTIONS + (skills ? SKILL_INSTRUCTIONS : ""),
    },
    STATIC_CACHE,
  );
}

export async function dispatchModern(request: Request, env: Env, rpc: JsonRpcRequest, id: JsonRpcId): Promise<Response> {
  const method = rpc.method as string;
  switch (method) {
    case "server/discover":
      return json(rpcResult(id, discover(env)));
    case "tools/list":
      return json(rpcResult(id, completeResult({ tools: TOOL_DEFINITIONS }, STATIC_CACHE)));
    case "tools/call": {
      const outcome = await runToolCall(request, env, rpc.params);
      if ("invalid" in outcome) return json(rpcError(id, RPC.invalidParams, outcome.invalid));
      return json(rpcResult(id, completeResult({ ...outcome.result })));
    }
  }

  const handler = Object.hasOwn(SKILL_METHODS, method) && releasesApiEnabled(env) ? SKILL_METHODS[method] : undefined;
  if (handler === undefined) {
    return json(rpcError(id, RPC.methodNotFound, "Method not found"), 404);
  }
  try {
    const outcome = await handler(env, rpc.params);
    if ("error" in outcome) return json(rpcError(id, outcome.error.code, outcome.error.message, outcome.error.data));
    return json(rpcResult(id, completeResult(outcome.result, outcome.cache)));
  } catch (error) {
    // Storage inconsistencies and driver errors stay in the log; the caller gets the generic internal error.
    console.error(`[mcp] ${method} failed:`, error instanceof Error ? error.message : String(error));
    return json(rpcError(id, RPC.internalError, "Internal error"));
  }
}
