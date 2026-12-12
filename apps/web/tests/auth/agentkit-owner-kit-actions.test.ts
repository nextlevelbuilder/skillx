import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BODY, createKitHarness, skillText } from "../personal-kits/kit-harness";
import type { KitHarness } from "../personal-kits/kit-harness";
import { IDENTITY_ENV, useAgentKitToken } from "./agentkit-token-harness";

/** A linked AgentKit token holding `owner:manage:@alpha` deletes and restores the owner's personal kits, and no other handle's. */
let k: KitHarness;
let token: (scope?: string) => Promise<string>;

beforeEach(async () => {
  k = await createKitHarness();
  ({ token } = await useAgentKitToken(k.h.deps.db, k.h.d1.raw));
  await k.publish("@alpha/demo", "1.0.0", { "SKILL.md": skillText(BODY) });
  const document = k.doc([await k.entry("@alpha/demo", "1.0.0")]);
  expect((await k.call("revisions", { expectedGeneration: 0, idempotencyKey: k.idem(), document })).status).toBe(201);
});
afterEach(() => vi.unstubAllGlobals());

const kitAudit = () => k.h.d1.raw.prepare("SELECT subject_name, actor_kind, actor_id, action, credential_kind FROM package_audit ORDER BY created_at, rowid").all();

describe("kit owner actions with a linked AgentKit token", () => {
  it("soft-deletes and restores the owner's kit", async () => {
    expect((await k.call("delete", {}, { key: await token(), env: IDENTITY_ENV })).status).toBe(200);
    expect((await k.call("")).status).toBe(404);
    expect((await k.call("restore", {}, { key: await token(), env: IDENTITY_ENV })).status).toBe(200);
    expect((await k.call("")).status).toBe(200);
    expect(kitAudit()).toEqual([
      { subject_name: "@alpha/my-kit", actor_kind: "user", actor_id: "user-a", action: "delete", credential_kind: "agentkit_token" },
      { subject_name: "@alpha/my-kit", actor_kind: "user", actor_id: "user-a", action: "restore", credential_kind: "agentkit_token" },
    ]);
  });

  it("answers 403 auth.scope_missing for a kit under another handle", async () => {
    const res = await k.call("delete", {}, { kit: "@beta/my-kit", key: await token(), env: IDENTITY_ENV });
    expect(res).toMatchObject({ status: 403, body: { error: { code: "auth.scope_missing" } } });
    expect(kitAudit()).toEqual([]);
  });

  it("refuses a read-only token with 401", async () => {
    expect((await k.call("delete", {}, { key: await token("skillx-kits:read"), env: IDENTITY_ENV })).status).toBe(401);
    expect(kitAudit()).toEqual([]);
  });
});
