import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentKitResolver } from "~/lib/agentkit/bearer-credential";
import { ingestRelease } from "~/lib/releases/ingest-release";
import { action as promoteAction } from "~/routes/api.v1.release-promote";
import { tarOf } from "../releases/release-harness";
import { envOf, skillFiles, useStateHarness } from "../releases/release-state-helpers";
import type { Harness } from "../releases/release-state-helpers";
import { IDENTITY_ENV, useAgentKitToken } from "./agentkit-token-harness";

/**
 * A linked AgentKit token publishes and promotes like a scoped
 * `releases:publish:@<handle>` key, for the personal handles the account
 * owns, and records `agentkit:<userId>` where a key records its id.
 */
let h: Harness;
let token: (scope?: string) => Promise<string>;

beforeEach(async () => {
  h = await useStateHarness();
  ({ token } = await useAgentKitToken(h.deps.db, h.d1.raw));
});
afterEach(() => vi.unstubAllGlobals());

async function upload(name: string, key: string, flag = true, version = "1.0.0") {
  const [scope, slug] = name.split("/") as [string, string];
  const env = { ...IDENTITY_ENV, SKILLX_AGENTKIT_IDENTITY: flag ? "1" : "0", DB: h.deps.db };
  const res = await ingestRelease(h.request(name, tarOf(skillFiles()), { key, version }), { scope, slug }, { ...h.deps, agentKit: agentKitResolver(env as never) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function promote(name: string, key: string, body: unknown) {
  const [scope, slug] = name.split("/") as [string, string];
  const request = new Request(`https://skillx.test/api/v1/packages/${name}/releases/1.0.0/promote`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  const res = await promoteAction({ request, params: { scope, slug, version: "1.0.0" }, context: { cloudflare: { env: envOf(IDENTITY_ENV) } } } as never);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe("release publish with a linked AgentKit token", () => {
  it("publishes under an owned personal handle", async () => {
    expect((await upload("@alpha/demo", await token())).status).toBe(200);
  });

  it("answers 403 auth.scope_missing for another account's handle and for a read-only token", async () => {
    expect((await upload("@beta/demo", await token())).body.error.code).toBe("auth.scope_missing");
    expect((await upload("@alpha/demo", await token("skillx-kits:read"))).body.error.code).toBe("auth.scope_missing");
    expect(h.releaseRows()).toEqual([]);
  });

  it("answers the publisher-state code, not scope_missing, for an owned but suspended handle", async () => {
    h.d1.raw.prepare("UPDATE publishers SET state = 'suspended' WHERE handle = 'alpha'").run();
    const res = await upload("@alpha/demo", await token());
    expect(res.status).toBe(403);
    expect(res.body.error.code).not.toBe("auth.scope_missing");
    expect(h.releaseRows()).toEqual([]);
  });

  it("is refused as an invalid key while the identity flag is off", async () => {
    expect(await upload("@alpha/demo", await token(), false)).toMatchObject({ status: 401, body: { error: { code: "auth.invalid_key" } } });
  });

  it("promotes like a publish key (promotions only) and records agentkit:<userId>", async () => {
    expect((await upload("@alpha/demo", await token())).status).toBe(200);
    expect((await promote("@alpha/demo", await token(), { from: "stable", to: "beta" })).body.error.code).toBe("promote.demotion_forbidden");
    h.d1.raw.prepare("UPDATE package_releases SET channel = 'alpha'").run();
    expect((await promote("@alpha/demo", await token(), { from: "alpha", to: "beta" })).status).toBe(200);
    const rows = h.d1.raw.prepare("SELECT actor_kind, actor_id, outcome, credential_kind FROM release_state_audit WHERE subject_kind = 'release_channel' ORDER BY rowid").all();
    expect(rows.at(-1)).toEqual({ actor_kind: "publisher_key", actor_id: "agentkit:user-a", outcome: "applied", credential_kind: "agentkit_token" });
  });
});
