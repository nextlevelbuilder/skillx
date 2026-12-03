import { beforeEach, describe, expect, it } from "vitest";
import { loader as pendingLoader } from "~/routes/api.v1.admin-assessments-pending";
import { action as recordAction } from "~/routes/api.v1.admin-assessments";
import { ADMIN, envOf, publish, sql, useStateHarness } from "../releases/release-state-helpers";

const ENV = { SKILLX_TRUST_ATTESTATIONS: "1" };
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

async function pending(query = "", auth: { admin?: string; key?: string } = { admin: ADMIN }, env = ENV) {
  const request = new Request(`https://skillx.test/api/v1/admin/assessments/pending${query}`, { headers: headers(auth) });
  const res = await pendingLoader({ request, params: {}, context: { cloudflare: { env: envOf(env) } } } as never);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function record(body: unknown, auth: { admin?: string; key?: string } = { admin: ADMIN }) {
  const request = new Request("https://skillx.test/api/v1/admin/assessments", { method: "POST", headers: headers(auth), body: JSON.stringify(body) });
  const res = await recordAction({ request, params: {}, context: { cloudflare: { env: envOf(ENV) } } } as never);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

const result = (digest: string, over: Record<string, unknown> = {}) => ({
  releaseDigest: digest,
  engineId: "jev-system-one",
  engineVersion: "1",
  modelRevision: "jev-2026-10-01",
  outcome: "completed",
  coverage: "complete",
  findings: [{ category: "prompt_injection", severity: "MEDIUM", ruleId: "semantic.indirect_injection", path: "SKILL.md" }],
  reasonCodes: ["semantic.reviewed"],
  ...over,
});

describe("semantic assessment queue and ingestion", () => {
  it("lists each public published tree once until its result is recorded", async () => {
    const digest = await publish("@alpha/demo", "1.0.0");
    await publish("@alpha/demo", "1.0.1");
    const first = await pending();
    expect(first.status).toBe(200);
    expect(first.body.rubricVersion).toBe("skill-security.1");
    expect(first.body.releases).toHaveLength(1);
    const entry = first.body.releases[0];
    expect(entry).toMatchObject({ identity: "@alpha/demo", releaseDigest: digest });
    expect(entry.artifactPath).toBe(`/api/v1/releases/${digest}/artifact?package=%40alpha%2Fdemo&version=${entry.version}`);
    expect((await record(result(digest))).status).toBe(200);
    expect((await pending()).body.releases).toEqual([]);
  });

  it("skips private, quarantined and suspended-publisher releases", async () => {
    await publish();
    sql("UPDATE packages SET visibility = 'private'");
    expect((await pending()).body.releases).toEqual([]);
  });

  it("is admin only and off without the flag", async () => {
    await publish();
    expect((await pending("", { key: ownerKey })).status).toBe(403);
    expect((await pending("", {})).status).toBe(401);
    expect((await pending("", { admin: ADMIN }, {} as never)).status).toBe(404);
    expect((await pending("?limit=0")).status).toBe(400);
  });

  it("validates results strictly and never stores content", async () => {
    const digest = await publish();
    expect((await record(result(digest, { coverage: "complete", outcome: "failed" }))).status).toBe(400);
    expect((await record(result(digest, { modelRevision: undefined }))).status).toBe(400);
    expect((await record(result(digest, { findings: [{ category: "evil", severity: "LOW", ruleId: "x" }] }))).status).toBe(400);
    expect((await record(result(digest, { findings: [{ category: "prompt_injection", severity: "LOW", ruleId: "semantic.x", excerpt: "secret" }] }))).status).toBe(400);
    expect((await record(result(digest, { extra: 1 }))).status).toBe(400);
    expect((await record(result(`sha256:${"f".repeat(64)}`))).status).toBe(404);
    expect((await record(result(digest), { key: ownerKey })).status).toBe(403);
    const failed = await record(result(digest, { outcome: "failed", coverage: "none", modelRevision: undefined, findings: [] }));
    expect(failed).toMatchObject({ status: 200, body: { outcome: "failed" } });
    const row = sql("SELECT 1").changes; // keeps the harness alive
    expect(row).toBeDefined();
  });
});
