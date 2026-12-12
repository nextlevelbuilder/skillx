import { describe, expect, it } from "vitest";
import { canonicalJson } from "./canonical-json";
import { RELEASE_FIXTURE_KEY_ID } from "./fixtures/release-fixtures";
import { RELEASE_MANIFEST_V2_KIT_FIXTURE } from "./fixtures/release-v2-fixtures";
import vectorFile from "./fixtures/kit-binding-v1.json";
import {
  KIT_BINDING_CODES,
  kitBindingCovers,
  kitBindingSigningPayload,
  kitOfSourcePath,
  signKitBinding,
  verifyKitBinding,
} from "./kit-binding";
import type { SkillxKitBinding, UnsignedKitBinding } from "./kit-binding";
import { RELEASE_SIGNATURE_CODES, releaseManifestDigest, signReleaseManifest } from "./release-manifest";
import type { SkillxReleaseManifest } from "./release-manifest";
import { signPayload } from "./release-signature";
import {
  VECTOR_KEY_SEED_TEXT,
  decoder,
  describeVectorKey,
  fromBase64,
  vectorKey,
  writeVectorFile,
  writeVectorsRequested,
} from "./test-support/vector-key";
import type { VectorKeyDescription } from "./test-support/vector-key";

/**
 * Golden cross-language vectors for `skillx.kit-binding/v1`
 * (`fixtures/kit-binding-v1.json`), for gateways that match an AgentKit
 * entitlement lease to a SkillX kit release. Same public test key as the
 * release vectors. Regenerate after an intentional contract change with
 * `SKILLX_WRITE_RELEASE_VECTORS=1 pnpm vitest run packages/contracts/src`.
 */

interface BindingVectors {
  description: string;
  testKey: VectorKeyDescription;
  manifest: string;
  manifestDigest: string;
  valid: Array<{ name: string; document: string; signingPayload: string }>;
  invalid: Array<{ name: string; document: string; expectedCode: string }>;
}

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

async function buildVectors(): Promise<BindingVectors> {
  const key = await vectorKey(VECTOR_KEY_SEED_TEXT);
  const manifest = await signReleaseManifest(RELEASE_MANIFEST_V2_KIT_FIXTURE, key.privateKey);
  const manifestDigest = await releaseManifestDigest(manifest);
  const base: UnsignedKitBinding = {
    schemaVersion: "skillx.kit-binding/v1",
    identity: manifest.identity,
    version: manifest.version,
    releaseDigest: manifest.releaseDigest,
    manifestDigest,
    kit: "core",
    kitReleaseDigests: [DIGEST_A, DIGEST_B],
    issuedAt: manifest.createdAt,
    keyId: RELEASE_FIXTURE_KEY_ID,
    signatureAlgorithm: "ed25519",
  };
  const signRaw = async (over: Record<string, unknown>) => {
    const unsigned = { ...base, ...over } as UnsignedKitBinding;
    return { ...unsigned, signature: await signPayload(kitBindingSigningPayload(unsigned), key.privateKey) } as SkillxKitBinding;
  };
  const valid = await signKitBinding(base, key.privateKey);
  const single = await signKitBinding({ ...base, kitReleaseDigests: [DIGEST_B] }, key.privateKey);
  const tampered = { ...valid, kitReleaseDigests: [DIGEST_A, `sha256:${"c".repeat(64)}`] };
  return {
    description: "skillx.kit-binding/v1: a signed link from one @agentkit kit release to the agentkit.best kit release digests a lease names",
    testKey: describeVectorKey(RELEASE_FIXTURE_KEY_ID, VECTOR_KEY_SEED_TEXT, key),
    manifest: canonicalJson(manifest),
    manifestDigest,
    valid: [valid, single].map((binding, i) => ({
      name: i === 0 ? "two kit release digests" : "one kit release digest",
      document: canonicalJson(binding),
      signingPayload: decoder.decode(kitBindingSigningPayload(binding)),
    })),
    invalid: [
      { name: "tampered digest list", document: canonicalJson(tampered), expectedCode: RELEASE_SIGNATURE_CODES.mismatch },
      { name: "another version", document: canonicalJson(await signRaw({ version: "9.9.9" })), expectedCode: KIT_BINDING_CODES.manifestMismatch },
      { name: "another manifest digest", document: canonicalJson(await signRaw({ manifestDigest: DIGEST_A })), expectedCode: KIT_BINDING_CODES.manifestMismatch },
      { name: "another kit than the source path", document: canonicalJson(await signRaw({ kit: "engineer" })), expectedCode: KIT_BINDING_CODES.kitMismatch },
      { name: "unsorted digests", document: canonicalJson(await signRaw({ kitReleaseDigests: [DIGEST_B, DIGEST_A] })), expectedCode: "order" },
      { name: "bare hex digest", document: canonicalJson(await signRaw({ kitReleaseDigests: ["a".repeat(64)] })), expectedCode: "pattern" },
      { name: "non-canonical bytes", document: JSON.stringify(valid, null, 1), expectedCode: KIT_BINDING_CODES.nonCanonical },
    ],
  };
}

const committed = vectorFile as unknown as BindingVectors;
const keys = () => new Map([[committed.testKey.keyId, fromBase64(committed.testKey.publicKeyBase64)]]);
const manifest = () => JSON.parse(committed.manifest) as SkillxReleaseManifest;

describe("skillx.kit-binding/v1 cross-language vectors", () => {
  it.runIf(writeVectorsRequested)("writes the vector file", async () => {
    await writeVectorFile("kit-binding-v1.json", await buildVectors());
  });

  it.skipIf(writeVectorsRequested)("match the committed vector file", async () => {
    expect(committed).toEqual(await buildVectors());
  });

  it.skipIf(writeVectorsRequested)("accept every valid vector", async () => {
    for (const vector of committed.valid) {
      expect(await verifyKitBinding(vector.document, keys(), { manifest: manifest() }), vector.name).toEqual({ valid: true, issues: [] });
    }
  });

  it.skipIf(writeVectorsRequested)("reject every invalid vector with exactly its code", async () => {
    for (const vector of committed.invalid) {
      const result = await verifyKitBinding(vector.document, keys(), { manifest: manifest() });
      expect(result.issues.map((i) => i.code), vector.name).toEqual([vector.expectedCode]);
    }
  });
});

describe("kit binding helpers", () => {
  it("reads the kit from the kit skill source layout only", () => {
    expect(kitOfSourcePath("kits/engineer/skills/ak-plan")).toBe("engineer");
    expect(kitOfSourcePath("kits/engineer/skills/ak-plan/sub")).toBeNull();
    expect(kitOfSourcePath("skills/ak-plan")).toBeNull();
    expect(kitOfSourcePath(null)).toBeNull();
  });

  it("covers a lease package only for the exact kit and a listed digest", () => {
    const binding = { kit: "engineer", kitReleaseDigests: [DIGEST_A] };
    expect(kitBindingCovers(binding, { id: "engineer", digest: DIGEST_A })).toBe(true);
    expect(kitBindingCovers(binding, { id: "engineer", digest: DIGEST_B })).toBe(false);
    expect(kitBindingCovers(binding, { id: "engineer-lite", digest: DIGEST_A })).toBe(false);
  });

  it("refuses to sign an invalid binding", async () => {
    const key = await vectorKey(VECTOR_KEY_SEED_TEXT);
    const bad = { ...JSON.parse(committed.valid[0]!.document), kitReleaseDigests: [] } as SkillxKitBinding;
    const { signature: _s, ...unsigned } = bad;
    await expect(signKitBinding(unsigned, key.privateKey)).rejects.toThrow(/kitReleaseDigests length/);
  });
});
