import { beforeEach, describe, expect, it } from "vitest";
import { decideAutoTrust, verifyReleaseStatus, verifySecurityAttestation } from "@skillx/contracts";
import type { SkillxReleaseManifest, SkillxSecurityAttestation } from "@skillx/contracts";
import { putResult } from "~/lib/trust/assessment-store";
import { readReleaseAttestation } from "~/lib/trust/attestation-issue";
import { thresholdsFromEnv } from "~/lib/trust/reputation-eligibility";
import { NOW, TEST_KEY_ID, createHarness, file, tarOf } from "../releases/release-harness";
import { statusHelpers } from "../releases/release-status-helpers";

const HOUR = 3600_000;
const at = (h: number) => new Date(NOW.getTime() + h * HOUR);
const REPO = "https://github.com/alpha/demo";
const PROVENANCE = { repo: REPO, commit: "a".repeat(40), path: "skills/demo" };
const RUBRIC = "skill-security.1";
const THRESHOLDS = thresholdsFromEnv({ SKILLX_TRUST_MIN_COMPOSITE_BP: "5000" });
let h: Awaited<ReturnType<typeof createHarness>>;

beforeEach(async () => {
  h = await createHarness();
});

const sql = (q: string, ...p: Array<string | number | null>) => h.d1.raw.prepare(q).run(...p);

async function publish(visibility: "public" | "private" = "public", body = "# Demo\n") {
  const res = await h.upload("@alpha/demo", tarOf([file("SKILL.md", `---\nname: demo\ndescription: Demo skill\n---\n${body}`)]), {
    metadata: { version: "1.0.0", sourceProvenance: PROVENANCE, visibility },
  });
  expect(res.status).toBe(200);
  return res.body.releaseDigest as string;
}

function listing(score: number) {
  sql(
    `INSERT INTO skills (id, name, slug, description, content, author, category, created_at, updated_at, source_repo, source_path, composite_score, rating_count, install_count, risk_label)
     VALUES ('s1', 'demo', 'alpha-demo', 'd', 'c', 'alpha', 'dev', 1, 1, 'alpha/demo', 'skills/demo', ?, 20, 900, 'safe')`,
    score,
  );
}

async function semantic(digest: string, findings: unknown[] = []) {
  await putResult(h.deps.db, digest, RUBRIC, {
    engine: { kind: "semantic", id: "jev-system-one", version: "1", outcome: "completed", modelRevision: "jev-2026-10-01" },
    coverage: "complete",
    findings: findings as never,
    reasonCodes: [],
  }, NOW.getTime());
}

async function attest(now: Date) {
  const request = new Request("https://skillx.test/api/v1/packages/@alpha/demo/releases/1.0.0/attestation");
  const ctx = { db: h.deps.db, bucket: h.deps.bucket, userId: null, request };
  const res = await readReleaseAttestation(ctx, { scope: "@alpha", slug: "demo", version: "1.0.0" }, {
    loadSigner: h.deps.loadSigner, activeKeyId: TEST_KEY_ID, thresholds: THRESHOLDS, rubricVersion: RUBRIC, now: () => now,
  });
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { res, bytes, doc: JSON.parse(new TextDecoder().decode(bytes)) as SkillxSecurityAttestation };
}

async function verify(bytes: Uint8Array, now: Date, previous: SkillxSecurityAttestation | null = null) {
  const row = h.releaseRows()[0]!;
  const object = await h.deps.bucket.get(row.signed_manifest_key as string);
  const manifest = JSON.parse(new TextDecoder().decode(await object!.arrayBuffer())) as SkillxReleaseManifest;
  return { result: await verifySecurityAttestation(bytes, new Map([[TEST_KEY_ID, h.signingKey.publicKey]]), { manifest, now, previous }), manifest };
}

describe("security attestation endpoint", () => {
  it("is untrusted UNKNOWN while the semantic assessment is pending, and verifies", async () => {
    await publish();
    listing(0.8);
    const a = await attest(at(1));
    expect(a.res.status).toBe(200);
    expect(a.doc).toMatchObject({ verdict: "untrusted", sequence: 1, assessment: { riskLevel: "UNKNOWN", coverage: "partial" } });
    expect(a.doc.assessment.engines.map((e) => `${e.kind}:${e.outcome}`)).toEqual(["static:completed", "semantic:not_run"]);
    expect((await verify(a.bytes, at(1))).result).toEqual({ valid: true, issues: [] });
    expect((await attest(at(2))).bytes).toEqual(a.bytes);
  });

  it("is trusted once both engines complete clean and reputation is eligible; auto-trust needs a published status", async () => {
    const digest = await publish();
    listing(0.8);
    const pending = await attest(at(1));
    await semantic(digest);
    const a = await attest(at(2));
    expect(a.doc).toMatchObject({ verdict: "trusted", sequence: 2, assessment: { riskLevel: "LOW", coverage: "complete" }, reputation: { eligible: true, compositeScoreBp: 8000 } });
    const { result, manifest } = await verify(a.bytes, at(2), pending.doc);
    expect(result.valid).toBe(true);
    const status = await statusHelpers(h).status(at(2));
    expect((await verifyReleaseStatus(status.bytes, new Map([[TEST_KEY_ID, h.signingKey.publicKey]]), { manifest, now: at(2) })).valid).toBe(true);
    expect(decideAutoTrust(a.doc, status.doc)).toEqual({ trusted: true });
  });

  it("never trusts below the threshold or with a semantic HIGH finding", async () => {
    const digest = await publish();
    listing(0.3);
    await semantic(digest);
    expect((await attest(at(1))).doc).toMatchObject({ verdict: "untrusted", reputation: { eligible: false } });
    sql("UPDATE skills SET composite_score = 0.9");
    await semantic(digest, [{ category: "data_exfiltration", severity: "HIGH", engine: "semantic", ruleId: "semantic.exfiltration", path: "SKILL.md" }]);
    expect((await attest(at(2))).doc).toMatchObject({ verdict: "untrusted", assessment: { riskLevel: "HIGH" } });
  });

  it("holds a yanked release untrusted, and revokes terminally on quarantine", async () => {
    const digest = await publish();
    listing(0.8);
    await semantic(digest);
    const trusted = await attest(at(1));
    sql("UPDATE package_releases SET release_state = 'yanked', yanked_at = 2");
    const yanked = await attest(at(2));
    expect(yanked.doc).toMatchObject({ verdict: "untrusted" });
    expect(yanked.doc.assessment.reasonCodes).toContain("status.release_yanked");
    sql("UPDATE package_releases SET release_state = 'quarantined', quarantined_at = 3, yanked_at = NULL");
    const revoked = await attest(at(3));
    expect(revoked.doc.verdict).toBe("revoked");
    expect((await verify(revoked.bytes, at(3), yanked.doc)).result.valid).toBe(true);
    sql("UPDATE package_releases SET release_state = 'published', quarantined_at = NULL");
    const after = await attest(at(4));
    expect(after.doc.verdict).toBe("revoked");
    expect((await verify(after.bytes, at(4), revoked.doc)).result.valid).toBe(true);
    expect(trusted.doc.sequence).toBeLessThan(after.doc.sequence);
  });

  it("revokes for a suspended publisher and 404s non-public releases", async () => {
    await publish();
    sql("UPDATE publishers SET state = 'suspended' WHERE handle = 'alpha'");
    expect((await attest(at(1))).doc.verdict).toBe("revoked");
    h = await createHarness();
    await publish("private");
    await expect(attest(at(1))).rejects.toMatchObject({ status: 404 });
  });

  it("quarantines a leaked secret at publish and attests a CRITICAL revoked release", async () => {
    await publish("public", `token ghp_${"a".repeat(36)}\n`);
    const a = await attest(at(1));
    expect(a.doc).toMatchObject({ verdict: "revoked", assessment: { riskLevel: "CRITICAL" } });
    expect(new TextDecoder().decode(a.bytes)).not.toContain("ghp_");
  });
});
