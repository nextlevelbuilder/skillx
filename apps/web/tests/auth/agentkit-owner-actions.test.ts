import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeRequestedScopes, releasePublishScope } from "~/lib/auth/api-key-scopes";
import { tarOf } from "../releases/release-harness";
import { ADMIN, change, expectError, publish, skillFiles, stateOf, useStateHarness } from "../releases/release-state-helpers";
import type { Harness } from "../releases/release-state-helpers";
import { manage, packageAudit, visibilityOf } from "../creator/creator-helpers";
import { IDENTITY_ENV, useAgentKitToken } from "./agentkit-token-harness";

/**
 * A linked AgentKit access token as the package owner: `skillx-kits:write`
 * translates to the token-only `owner:manage:@<handle>` for each personal
 * handle the account owns, which lets the token yank, narrow visibility, and
 * delete or restore. Unyank, widening and anything admin-only stay refused,
 * as do other handles and every stored API key. Every audit row names the
 * credential kind (`agentkit_token`, `session`, `api_key`; NULL for the admin).
 */
const session = vi.hoisted(() => ({ user: null as { id: string } | null }));
vi.mock("~/lib/auth/session-helpers", () => ({
  getSession: async () => (session.user === null ? null : { user: session.user }),
}));

let h: Harness;
let token: (scope?: string) => Promise<string>;
const env = IDENTITY_ENV;

beforeEach(async () => {
  h = await useStateHarness();
  session.user = null;
  ({ token } = await useAgentKitToken(h.deps.db, h.d1.raw));
  await publish();
});
afterEach(() => vi.unstubAllGlobals());

const credentialRows = (table: "package_audit" | "release_state_audit") =>
  h.d1.raw.prepare(`SELECT actor_kind, credential_kind FROM ${table} ORDER BY created_at, rowid`).all().map((r: any) => [r.actor_kind, r.credential_kind]);

async function publishBeta() {
  const key = await h.createKey("user-b", [releasePublishScope("beta")]);
  expect((await h.upload("@beta/demo", tarOf(skillFiles()), { key })).status).toBe(200);
}

describe("owner actions with a linked AgentKit token", () => {
  it("yanks a release but cannot unyank it", async () => {
    const res = await change("@alpha/demo", "1.0.0", { from: "published", to: "yanked" }, { key: await token(), env });
    expect(res.status).toBe(200);
    expect(stateOf("1.0.0")).toBe("yanked");
    expectError(await change("@alpha/demo", "1.0.0", { from: "yanked", to: "published" }, { key: await token(), env }), 403, "transition.admin_only");
    expect(stateOf("1.0.0")).toBe("yanked");
  });

  it("narrows visibility but never widens it, even with approve", async () => {
    expect((await manage("@alpha/demo", "visibility", { from: "public", to: "private" }, { key: await token(), env })).status).toBe(200);
    expect(visibilityOf(h, "@alpha/demo").visibility).toBe("private");
    const widen = await manage("@alpha/demo", "visibility", { from: "private", to: "public", approve: true }, { key: await token(), env });
    expectError(widen, 403, "visibility.approval_required");
    expect(visibilityOf(h, "@alpha/demo").visibility).toBe("private");
  });

  it("soft-deletes and restores a package", async () => {
    expect((await manage("@alpha/demo", "delete", {}, { key: await token(), env })).status).toBe(200);
    expect(visibilityOf(h, "@alpha/demo").deleted_at).not.toBeNull();
    expect((await manage("@alpha/demo", "restore", {}, { key: await token(), env })).status).toBe(200);
    expect(visibilityOf(h, "@alpha/demo").deleted_at).toBeNull();
    expect(packageAudit(h).map((row) => [row.actor_kind, row.actor_id, row.action])).toEqual([
      ["user", "user-a", "delete"],
      ["user", "user-a", "restore"],
    ]);
  });

  it("cannot restore a package the admin deleted", async () => {
    expect((await manage("@alpha/demo", "delete", {}, { admin: ADMIN })).status).toBe(200);
    expectError(await manage("@alpha/demo", "restore", {}, { key: await token(), env }), 403, "restore.admin_deleted");
    expect(credentialRows("package_audit")).toEqual([["admin", null]]);
  });

  it("answers 403 auth.scope_missing for another account's handle and for @agentkit", async () => {
    await publishBeta();
    expectError(await manage("@beta/demo", "delete", {}, { key: await token(), env }), 403, "auth.scope_missing");
    expectError(await change("@beta/demo", "1.0.0", { from: "published", to: "yanked" }, { key: await token(), env }), 403, "auth.scope_missing");
    expectError(await manage("@agentkit/demo", "delete", {}, { key: await token(), env }), 403, "auth.scope_missing");
    expect(packageAudit(h)).toEqual([]);
  });

  it("refuses a token without skillx-kits:write, and every token while the flag is off", async () => {
    expectError(await manage("@alpha/demo", "delete", {}, { key: await token("skillx-kits:read"), env }), 401, "invalid_api_key");
    expectError(await manage("@alpha/demo", "delete", {}, { key: await token() }), 401, "invalid_api_key");
    expect(packageAudit(h)).toEqual([]);
  });
});

describe("owner:manage on stored API keys", () => {
  it("cannot be minted as an API key", () => {
    expect(() => normalizeRequestedScopes(["owner:manage:@alpha"])).toThrow(/AgentKit access token/);
  });

  it("is dropped from a stored key, which keeps its 401 on owner routes", async () => {
    const forged = await h.createKey("user-a", ["owner:manage:@alpha"]);
    const mixed = await h.createKey("user-a", ["owner:manage:@alpha", "kits:write:@alpha"]);
    for (const key of [forged, mixed, h.alphaKey]) {
      expectError(await manage("@alpha/demo", "delete", {}, { key, env }), 401, "invalid_api_key");
      expectError(await change("@alpha/demo", "1.0.0", { from: "published", to: "yanked" }, { key, env }), 401, "invalid_api_key");
    }
    expect(packageAudit(h)).toEqual([]);
    expect(stateOf("1.0.0")).toBe("published");
  });
});

describe("credential kind on owner-action audit rows", () => {
  it("records agentkit_token for a token-driven yank, visibility change, delete and restore", async () => {
    expect((await change("@alpha/demo", "1.0.0", { from: "published", to: "yanked" }, { key: await token(), env })).status).toBe(200);
    expect(credentialRows("release_state_audit")).toEqual([["user", "agentkit_token"]]);
    expect((await manage("@alpha/demo", "visibility", { from: "public", to: "unlisted" }, { key: await token(), env })).status).toBe(200);
    expect((await manage("@alpha/demo", "delete", {}, { key: await token(), env })).status).toBe(200);
    expect((await manage("@alpha/demo", "restore", {}, { key: await token(), env })).status).toBe(200);
    expect(credentialRows("package_audit")).toEqual([
      ["user", "agentkit_token"],
      ["user", "agentkit_token"],
      ["user", "agentkit_token"],
    ]);
  });

  it("records session and api_key for the web session and an unscoped key, and nothing for the admin", async () => {
    const ownerKey = await h.createKey("user-a", null);
    session.user = { id: "user-a" };
    const sameOrigin = { headers: { Origin: "https://skillx.test" } };
    expect((await change("@alpha/demo", "1.0.0", { from: "published", to: "yanked" }, sameOrigin)).status).toBe(200);
    expect((await manage("@alpha/demo", "visibility", { from: "public", to: "private" }, { key: ownerKey })).status).toBe(200);
    expect((await manage("@alpha/demo", "delete", {}, sameOrigin)).status).toBe(200);
    expect((await manage("@alpha/demo", "restore", {}, { admin: ADMIN })).status).toBe(200);
    expect(credentialRows("release_state_audit")).toEqual([["user", "session"]]);
    expect(credentialRows("package_audit")).toEqual([
      ["user", "api_key"],
      ["user", "session"],
      ["admin", null],
    ]);
  });

  it("records the credential on a refused attempt too", async () => {
    expectError(await change("@alpha/demo", "1.0.0", { from: "published", to: "quarantined" }, { key: await token(), env }), 403, "transition.admin_only");
    expect(credentialRows("release_state_audit")).toEqual([["user", "agentkit_token"]]);
  });
});
