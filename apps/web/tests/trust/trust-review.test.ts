import { beforeEach, describe, expect, it } from "vitest";
import { loader as metricsLoader } from "~/routes/api.v1.admin-trust-metrics";
import { action as revokeAction } from "~/routes/api.v1.release-attestation-revoke";
import { action as recordAction } from "~/routes/api.v1.admin-assessments";
import { ADMIN, envOf, publish, sql, useStateHarness } from "../releases/release-state-helpers";

const ENV = { SKILLX_TRUST_ATTESTATIONS: "1" };
const PARAMS = { scope: "@alpha", slug: "demo", version: "1.0.0" };
let ownerKey: string;

beforeEach(async () => {
  const h = await useStateHarness();
  ownerKey = await h.createKey("user-a", null);
});

function headers(auth: { admin?: string; key?: string }) {
  const h = new Headers({ "Content-Type": "application/json" });
  if (auth.admin) h.set("X-Admin-Secret", auth.admin);
  if (auth.key) h.set("Authorization", `Bearer ${auth.key}`);
  return h;
}

async function metrics(auth: { admin?: string; key?: string } = { admin: ADMIN }) {
  const request = new Request("https://skillx.test/api/v1/admin/trust-metrics", { headers: headers(auth) });
  const res = await metricsLoader({ request, params: {}, context: { cloudflare: { env: envOf(ENV) } } } as never);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function revoke(body: unknown, auth: { admin?: string; key?: string } = { admin: ADMIN }, params: Record<string, string> = PARAMS) {
  const request = new Request("https://skillx.test/api/v1/packages/@alpha/demo/releases/1.0.0/attestation/revoke", { method: "POST", headers: headers(auth), body: JSON.stringify(body) });
  const res = await revokeAction({ request, params, context: { cloudflare: { env: envOf(ENV) } } } as never);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe("trust metrics and revocation", () => {
  it("reports coverage, queue and semantic outcomes", async () => {
    const digest = await publish("@alpha/demo", "1.0.0");
    const before = await metrics();
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ publicPublishedTrees: 1, pendingSemanticTrees: 1, revokedReleases: 0 });
    expect(before.body.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(0);
    const request = new Request("https://skillx.test/api/v1/admin/assessments", {
      method: "POST",
      headers: headers({ admin: ADMIN }),
      body: JSON.stringify({ releaseDigest: digest, engineId: "jev-system-one", engineVersion: "1", modelRevision: "m1", outcome: "completed", coverage: "complete", findings: [{ category: "prompt_injection", severity: "MEDIUM", ruleId: "semantic.x" }] }),
    });
    expect((await recordAction({ request, params: {}, context: { cloudflare: { env: envOf(ENV) } } } as never)).status).toBe(200);
    const after = await metrics();
    expect(after.body).toMatchObject({ pendingSemanticTrees: 0, oldestPendingAgeSeconds: null, semantic: { completed: 1 }, findingsBySeverity: { MEDIUM: 1 } });
    expect((await metrics({ key: ownerKey })).status).toBe(403);
  });

  it("revokes once, keeps the first reason, and validates input", async () => {
    await publish("@alpha/demo", "1.0.0");
    expect((await revoke({ reason: "incident" })).status).toBe(400);
    expect((await revoke({ reason: "revocation.x", extra: 1 })).status).toBe(400);
    expect((await revoke({ reason: "revocation.incident_report" }, { key: ownerKey })).status).toBe(403);
    expect((await revoke({ reason: "revocation.incident_report" }, { admin: ADMIN }, { ...PARAMS, version: "9.9.9" })).status).toBe(404);
    expect(await revoke({ reason: "revocation.incident_report" })).toMatchObject({ status: 200, body: { revoked: true, reason: "revocation.incident_report" } });
    expect((await revoke({ reason: "revocation.false_negative" })).body.reason).toBe("revocation.incident_report");
    expect((await metrics()).body.revokedReleases).toBe(1);
    expect(sql("SELECT 1").changes).toBeDefined();
  });
});
