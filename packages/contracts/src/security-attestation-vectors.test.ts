import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical-json";
import { RELEASE_MANIFEST_FIXTURE, RELEASE_MANIFEST_MINIMAL_FIXTURE } from "./fixtures/release-fixtures";
import { RELEASE_STATUS_PUBLISHED_FIXTURE, RELEASE_STATUS_YANKED_FIXTURE } from "./fixtures/release-status-fixtures";
import {
  SECURITY_ATTESTATION_PENDING_FIXTURE as PENDING,
  SECURITY_ATTESTATION_REVOKED_FIXTURE as REVOKED,
  SECURITY_ATTESTATION_TRUSTED_FIXTURE as TRUSTED,
} from "./fixtures/security-attestation-fixtures";
import vectorFile from "./fixtures/security-attestation-v1.json";
import { RELEASE_SIGNATURE_CODES, releaseManifestDigest, signReleaseManifest } from "./release-manifest";
import type { SkillxReleaseManifest } from "./release-manifest";
import { signPayload } from "./release-signature";
import { signReleaseStatus } from "./release-status";
import type { SkillxReleaseStatus } from "./release-status";
import { decideAutoTrust, securityAttestationSigningPayload, verifySecurityAttestation } from "./security-attestation";
import { SECURITY_ATTESTATION_CODES as C } from "./security-attestation-schema";
import type { SkillxSecurityAttestation, UnsignedSecurityAttestation } from "./security-attestation-schema";
import { OTHER_VECTOR_KEY_SEED_TEXT, VECTOR_KEY_SEED_TEXT, decoder, describeVectorKey, fromBase64, hex, sha256, vectorKey, writeVectorFile, writeVectorsRequested } from "./test-support/vector-key";
import type { VectorKeyDescription } from "./test-support/vector-key";

/**
 * Golden cross-language vectors for `skillx.security-attestation/v1`
 * (`fixtures/security-attestation-v1.json`), for AgentKit's Go verifier.
 * Regenerate with `SKILLX_WRITE_RELEASE_VECTORS=1 pnpm vitest run packages/contracts/src/security-attestation-vectors.test.ts`.
 */

interface Vector { name: string; manifest: string; now: string; previous: string | null; document: string }
interface Vectors {
  description: string;
  consumerRules: string[];
  testKey: VectorKeyDescription;
  manifests: Array<{ name: string; document: string; manifestDigest: string }>;
  statuses: Array<{ name: string; document: string }>;
  valid: Array<Vector & { signingPayload: string; signingPayloadSha256: string }>;
  invalid: Array<Vector & { expectedCode: string }>;
  autoTrust: Array<{ name: string; attestation: string; status: string; trusted: boolean; reason: string | null }>;
}

const FULL = "1.2.0 of the multi-file tree";
const NEXT = "1.2.1 of the same tree";
const DAY_ONE = "2026-10-13T12:00:00Z";
const DAY_TWO = "2026-10-14T12:00:00Z";

async function build(): Promise<Vectors> {
  const key = await vectorKey(VECTOR_KEY_SEED_TEXT);
  const other = await vectorKey(OTHER_VECTOR_KEY_SEED_TEXT);
  const raw = async (doc: Record<string, unknown>, k = key): Promise<SkillxSecurityAttestation> => ({
    ...(doc as unknown as UnsignedSecurityAttestation),
    signature: await signPayload(securityAttestationSigningPayload(doc as unknown as UnsignedSecurityAttestation), k.privateKey),
  });
  const doc = (a: unknown) => canonicalJson(a);
  const manifests: Vectors["manifests"] = [];
  for (const [name, base] of [[FULL, RELEASE_MANIFEST_FIXTURE], [NEXT, { ...RELEASE_MANIFEST_FIXTURE, version: "1.2.1" }]] as const) {
    const m = await signReleaseManifest(base, key.privateKey);
    manifests.push({ name, document: canonicalJson(m), manifestDigest: await releaseManifestDigest(m) });
  }
  const trusted = await raw({ ...TRUSTED });
  const pending = await raw({ ...PENDING });
  const revoked = await raw({ ...REVOKED });
  const with_ = (over: Record<string, unknown>, base: UnsignedSecurityAttestation = TRUSTED) => raw({ ...base, ...over });
  const assess = (over: Record<string, unknown>) => ({ ...TRUSTED.assessment, ...over });

  const valid: Vectors["valid"] = [];
  const validCases: Array<[string, SkillxSecurityAttestation, SkillxSecurityAttestation | null, string, string]> = [
    ["trusted first attestation", trusted, null, FULL, DAY_ONE],
    ["pending semantic assessment, UNKNOWN risk", pending, null, FULL, DAY_ONE],
    ["revoked after trusted", revoked, trusted, FULL, DAY_TWO],
    ["identical re-fetch", trusted, trusted, FULL, DAY_ONE],
    ["checked exactly at expiresAt", trusted, null, FULL, TRUSTED.expiresAt],
  ];
  for (const [name, a, prev, manifest, now] of validCases) {
    const payload = securityAttestationSigningPayload(a);
    valid.push({ name, manifest, now, previous: prev && doc(prev), document: doc(a), signingPayload: decoder.decode(payload), signingPayloadSha256: hex(await sha256(payload)) });
  }

  const invalid: Vectors["invalid"] = [];
  const add = (name: string, document: string, expectedCode: string, o: { previous?: SkillxSecurityAttestation; now?: string; manifest?: string } = {}) =>
    invalid.push({ name, manifest: o.manifest ?? FULL, now: o.now ?? DAY_ONE, previous: o.previous ? doc(o.previous) : null, document, expectedCode });
  const tampered = JSON.parse(doc(pending)) as SkillxSecurityAttestation;
  tampered.verdict = "trusted";
  add("reputation score changed after signing", doc({ ...trusted, reputation: { ...trusted.reputation, compositeScoreBp: 9999 } }), RELEASE_SIGNATURE_CODES.mismatch);
  add("signed by another key under the trusted key ID", doc(await raw({ ...TRUSTED }, other)), RELEASE_SIGNATURE_CODES.mismatch);
  add("unknown key ID", doc(await with_({ keyId: "skillx-unknown-key" })), RELEASE_SIGNATURE_CODES.unknownKey);
  add("pretty-printed", JSON.stringify(trusted, null, 2), C.nonCanonical);
  add("unknown schema version", doc(await with_({ schemaVersion: "skillx.security-attestation/v2" })), "unsupported_value");
  add("unknown member, correctly signed", doc(await with_({ autoTrust: true })), "unknown_field");
  add("unknown risk level, correctly signed", doc(await with_({ verdict: "untrusted", assessment: assess({ riskLevel: "NONE" }) })), C.unknownValue);
  add("unknown verdict, correctly signed", doc(await with_({ verdict: "allow" })), C.unknownValue);
  add("trusted with partial coverage", doc(await with_({ assessment: { ...PENDING.assessment, riskLevel: "LOW" } })), C.inconsistent);
  add("trusted while semantic engine pending (UNKNOWN)", doc(tampered), C.inconsistent);
  add("trusted without reputation eligibility", doc(await with_({ reputation: { ...TRUSTED.reputation, eligible: false } })), C.inconsistent);
  add(
    "CRITICAL finding hidden behind LOW risk",
    doc(await with_({ verdict: "untrusted", assessment: assess({ findings: [{ category: "credential_access", severity: "CRITICAL", engine: "static", ruleId: "static.credential_read" }] }) })),
    C.inconsistent,
  );
  add("lifetime longer than 7 days", doc(await with_({ expiresAt: "2026-10-20T05:00:01Z" })), C.invalidLifetime);
  add("attestation of another version of the same tree", doc(trusted), C.identityMismatch, { manifest: NEXT });
  add("wrong manifestDigest", doc(await with_({ manifestDigest: manifests[1]!.manifestDigest })), C.manifestMismatch);
  add("another release tree", doc(await with_({ releaseDigest: RELEASE_MANIFEST_MINIMAL_FIXTURE.releaseDigest })), C.digestMismatch);
  add("issued before the release", doc(await with_({ issuedAt: "2026-10-13T04:29:59Z" })), C.issuedBeforeRelease);
  add("expired one second after expiresAt", doc(trusted), C.expired, { now: "2026-10-14T05:00:01Z" });
  add("issuedAt 301 seconds ahead of the clock", doc(trusted), C.notYetValid, { now: "2026-10-13T04:54:59Z" });
  add("rollback to a lower sequence", doc(trusted), C.rollback, { previous: revoked, now: "2026-10-13T23:00:00Z" });
  add("same sequence, different bytes", doc(pending), C.conflict, { previous: trusted });
  add("higher sequence issued no later", doc(await with_({ sequence: 2 })), C.issuedAtRegression, { previous: trusted });
  add("trusted again after revocation", doc(await with_({ sequence: 3, issuedAt: "2026-10-14T10:00:00Z", expiresAt: "2026-10-15T10:00:00Z" })), C.invalidTransition, { previous: revoked, now: DAY_TWO });

  const published = await signReleaseStatus(RELEASE_STATUS_PUBLISHED_FIXTURE, key.privateKey);
  const yanked = await signReleaseStatus(RELEASE_STATUS_YANKED_FIXTURE, key.privateKey);
  const statuses = [{ name: "published", document: doc(published) }, { name: "yanked", document: doc(yanked) }];
  const autoTrust: Vectors["autoTrust"] = [];
  for (const [name, a, s] of [
    ["trusted + published", trusted, published],
    ["trusted + yanked status wins", trusted, yanked],
    ["revoked + published", revoked, published],
    ["pending + published", pending, published],
  ] as const) {
    const d = decideAutoTrust(a, s as SkillxReleaseStatus);
    autoTrust.push({ name, attestation: doc(a), status: s === published ? "published" : "yanked", trusted: d.trusted, reason: d.trusted ? null : d.reason });
  }
  return {
    description: "skillx.security-attestation/v1 signed vectors. The test key is public and MUST NOT be trusted outside tests. Contract: docs/security-attestation-contract.md.",
    consumerRules: [
      "verify the manifest (skillx.release vectors) and the release status (skillx.release-status vectors) first",
      "re-encode the received attestation canonically; any byte difference is attestation.non_canonical",
      "validate structure: unknown member unknown_field, missing required, unknown enum attestation.unknown_value, schemaVersion other than v1 unsupported_value, lifetime 0 < life <= 7 days else attestation.invalid_lifetime",
      "validate consistency (attestation.inconsistent): riskLevel never below the worst finding; UNKNOWN risk cannot hide a HIGH/CRITICAL finding; incomplete coverage cannot be LOW/MEDIUM; complete coverage needs every engine completed; trusted needs LOW, complete, completed static and semantic engines, no finding above LOW, reputation.eligible; eligible needs publisherVerified",
      "identity and version equal the manifest's, else attestation.identity_mismatch; then attestation.digest_mismatch, attestation.manifest_mismatch, attestation.issued_before_release",
      "verify the Ed25519 signature over the canonical JSON without signature: signature.unknown_key | signature.invalid_key | signature.mismatch",
      "issuedAt <= now + 300 s else attestation.not_yet_valid; now <= expiresAt else attestation.expired; never use an expired attestation to authorize a new install",
      "per manifestDigest against the last accepted attestation: lower sequence attestation.rollback; same sequence different bytes attestation.conflict; higher sequence needs later issuedAt (attestation.issued_at_regression); revoked is terminal (attestation.invalid_transition)",
      "auto-trust only when the verified attestation verdict is trusted AND the verified status for the same manifestDigest is published; precedence: deny.status_mismatch, deny.release_not_published, deny.revoked, deny.not_trusted",
    ],
    testKey: describeVectorKey(TRUSTED.keyId, VECTOR_KEY_SEED_TEXT, key),
    manifests,
    statuses,
    valid,
    invalid,
    autoTrust,
  };
}

const committed = vectorFile as unknown as Vectors;
const keys = () => new Map([[committed.testKey.keyId, fromBase64(committed.testKey.publicKeyBase64)]]);
function verify(v: Vector) {
  const m = committed.manifests.find((x) => x.name === v.manifest)!;
  return verifySecurityAttestation(v.document, keys(), {
    manifest: JSON.parse(m.document) as SkillxReleaseManifest,
    now: new Date(v.now),
    previous: v.previous === null ? null : (JSON.parse(v.previous) as SkillxSecurityAttestation),
  });
}

describe("skillx.security-attestation/v1 cross-language vectors", () => {
  it.runIf(writeVectorsRequested)("writes the vector file", async () => {
    await writeVectorFile("security-attestation-v1.json", await build());
  });
  it.skipIf(writeVectorsRequested)("match the committed vector file", async () => {
    expect(committed).toEqual(await build());
  });
  it.skipIf(writeVectorsRequested)("accept every valid vector", async () => {
    for (const v of committed.valid) expect(await verify(v), v.name).toEqual({ valid: true, issues: [] });
  });
  it.skipIf(writeVectorsRequested)("reject every invalid vector with exactly its code", async () => {
    for (const v of committed.invalid) expect([...new Set((await verify(v)).issues.map((i) => i.code))], v.name).toEqual([v.expectedCode]);
  });
  it.skipIf(writeVectorsRequested)("decide auto-trust only for trusted + published", () => {
    expect(committed.autoTrust.filter((v) => v.trusted).map((v) => v.name)).toEqual(["trusted + published"]);
    for (const v of committed.autoTrust) {
      const status = JSON.parse(committed.statuses.find((s) => s.name === v.status)!.document) as SkillxReleaseStatus;
      const d = decideAutoTrust(JSON.parse(v.attestation) as SkillxSecurityAttestation, status);
      expect(d.trusted ? null : d.reason, v.name).toBe(v.reason);
    }
  });
});
