/**
 * `tools/call` for both protocol eras of `/api/mcp`.
 *
 * Only `get_kit` reads the caller, and only to show an owner their own kit;
 * every other tool stays anonymous, so a credential never widens what it
 * returns. With personal kits off, `get_kit` answers `feature_disabled`
 * without touching credentials.
 */

import { personalKitsApiEnabled } from "~/lib/personal-kits/kit-http";
import { ReleaseHttpError } from "~/lib/releases/release-http";
import { resolveViewer } from "~/lib/releases/release-read";
import { errorResult, type ToolResult } from "./protocol";
import { callTool, TOOL_INTERNAL_ERROR } from "./tools";

export type ToolCallOutcome = { result: ToolResult } | { invalid: string };

export async function runToolCall(request: Request, env: Env, rawParams: unknown): Promise<ToolCallOutcome> {
  const params = (rawParams ?? {}) as { name?: unknown; arguments?: unknown };
  if (typeof params.name !== "string" || params.name.length === 0) {
    return { invalid: "tools/call requires a string `name`" };
  }
  let userId: string | null = null;
  if (params.name === "get_kit" && personalKitsApiEnabled(env as { SKILLX_PERSONAL_KITS_API?: string })) {
    try {
      userId = await resolveViewer(request, env);
    } catch (error) {
      if (error instanceof ReleaseHttpError) return { result: errorResult(error.message, { code: error.code }) };
      // Same shape as any other unexpected tool failure; the cause is only logged.
      console.error("[mcp] get_kit viewer resolution failed", error);
      return { result: errorResult("get_kit failed", { code: TOOL_INTERNAL_ERROR }) };
    }
  }
  return { result: await callTool(params.name, params.arguments, { env, userId, origin: new URL(request.url).origin }) };
}
