/**
 * `GET /api/v1/packages/@handle/slug/releases/:version/attestation`: the
 * signed `skillx.security-attestation/v1` of one public release
 * (docs/security-attestation-contract.md). Issued lazily and monotonically
 * like the release status: the latest document lives in R2 (create-only,
 * content-addressed) and its sequence in D1; it is reused while its content
 * is current, under the active key and younger than 12 hours, otherwise a
 * new one is signed with a higher sequence and recorded by compare-and-set.
 * Only public releases are attested; anything else is 404 (unverified).
 * A revoked attestation is terminal for its release.
 */
import { RELEASE_SIGNATURE_ALGORITHM, SKILLX_SECURITY_ATTESTATION_SCHEMA_VERSION, canonicalJson, canonicalJsonBytes, releaseManifestDigest, signSecurityAttestation } from "@skillx/contracts";
import type { SkillxSecurityAttestation, UnsignedSecurityAttestation } from "@skillx/contracts";
import { putCreateOnly } from "~/lib/releases/r2-create-only";
import { findReleaseForStatus, notFound, parsePackageIdentity, parseReleaseVersion } from "~/lib/releases/release-access";
import type { ReleaseRowAccess } from "~/lib/releases/release-access";
import { releaseError } from "~/lib/releases/release-http";
import { SHORT_TTL_SECONDS, VARY_VIEWER, cacheControl, readManifest } from "~/lib/releases/release-read";
import type { ReadContext } from "~/lib/releases/release-read";
import { sha256Hex } from "~/lib/releases/release-tree-read";
import type { RegistrySigner } from "~/lib/releases/sign-manifest";
import { releaseTimestamp } from "~/lib/releases/sign-manifest";
import { DEFAULT_RUBRIC_VERSION, composeAttestation } from "./attestation-compose";
import type { ComposedBody } from "./attestation-compose";
import { semanticResult, staticResult } from "./assessment-store";
import { loadEligibility, thresholdsFromEnv } from "./reputation-eligibility";
import type { EligibilityThresholds } from "./reputation-eligibility";

export const ATTESTATION_LIFETIME_SECONDS = 24 * 60 * 60;
export const ATTESTATION_REISSUE_SECONDS = 12 * 60 * 60;
const MAX_ATTESTATION_BYTES = 32 * 1024;
const MAX_ISSUE_ATTEMPTS = 3;
export const SEMANTIC_ENGINE = { kind: "semantic" as const, id: "jev-system-one", version: "1" };
export const attestationKey = (hex: string) => `attestations/sha256/${hex}.json`;

export interface AttestationDeps {
  loadSigner: () => Promise<RegistrySigner>;
  activeKeyId: string | undefined;
  thresholds: EligibilityThresholds;
  rubricVersion: string;
  now?: () => Date;
}

type TrustEnv = Partial<Record<"SKILLX_TRUST_RUBRIC_VERSION", string>> & Parameters<typeof thresholdsFromEnv>[0];

export function attestationSettings(env: TrustEnv): Pick<AttestationDeps, "thresholds" | "rubricVersion"> {
  const rubric = env.SKILLX_TRUST_RUBRIC_VERSION?.trim();
  return { thresholds: thresholdsFromEnv(env), rubricVersion: rubric && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(rubric) ? rubric : DEFAULT_RUBRIC_VERSION };
}

interface Pointer { sequence: number | null; issuedAtMs: number | null; key: string | null; revokedReason: string | null }

async function pointer(db: D1Database, id: string): Promise<Pointer> {
  const r = await db
    .prepare("SELECT attestation_sequence AS s, attestation_issued_at AS i, attestation_key AS k, attestation_revoked_reason AS rr, attestation_revoked_at AS ra FROM package_releases WHERE id = ?")
    .bind(id)
    .first<{ s: number | null; i: number | null; k: string | null; rr: string | null; ra: number | null }>();
  return { sequence: r?.s ?? null, issuedAtMs: r?.i ?? null, key: r?.k ?? null, revokedReason: r?.ra ? (r.rr ?? "revocation.admin") : null };
}

async function load(bucket: R2Bucket, key: string, manifestDigest: string): Promise<{ doc: SkillxSecurityAttestation; bytes: Uint8Array } | null> {
  const object = await bucket.get(key);
  if (object === null || object.size > MAX_ATTESTATION_BYTES) return null;
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (key !== attestationKey(await sha256Hex(bytes))) return null;
  try {
    const doc = JSON.parse(new TextDecoder().decode(bytes)) as SkillxSecurityAttestation;
    return doc.manifestDigest === manifestDigest && Number.isSafeInteger(doc.sequence) ? { doc, bytes } : null;
  } catch {
    return null;
  }
}

/** The revocation reason that applies now, or null. Hard denials never depend on reputation. */
function revocationFor(release: ReleaseRowAccess, p: Pointer, previous: SkillxSecurityAttestation | null): string | null {
  if (previous?.verdict === "revoked") return previous.assessment.reasonCodes.find((c) => c.startsWith("revocation.")) ?? "revocation.terminal";
  if (p.revokedReason !== null) return p.revokedReason;
  if (release.publisherState !== "active") return "revocation.publisher_revoked";
  if (release.state === "quarantined" || release.treeQuarantined) return "revocation.release_quarantined";
  return null;
}

const sameBody = (doc: SkillxSecurityAttestation, body: ComposedBody) =>
  canonicalJson({ v: doc.verdict, a: doc.assessment, r: doc.reputation }) === canonicalJson({ v: body.verdict, a: body.assessment, r: body.reputation });

function respond(release: ReleaseRowAccess, doc: SkillxSecurityAttestation, bytes: Uint8Array, key: string): Response {
  return new Response(bytes as Uint8Array<ArrayBuffer>, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": cacheControl(release, SHORT_TTL_SECONDS, false),
      "X-Content-Type-Options": "nosniff",
      ...VARY_VIEWER,
      ETag: `"${/([0-9a-f]{64})\.json$/.exec(key)?.[1] ?? ""}"`,
      "X-SkillX-Attestation-Verdict": doc.verdict,
      "X-SkillX-Release-Digest": release.releaseDigest,
    },
  });
}

export async function readReleaseAttestation(ctx: ReadContext, params: Record<string, string | undefined>, deps: AttestationDeps): Promise<Response> {
  const identity = parsePackageIdentity(params.scope, params.slug);
  const version = parseReleaseVersion(params.version);
  const nowMs = (deps.now?.() ?? new Date()).getTime();
  for (let attempt = 0; attempt < MAX_ISSUE_ATTEMPTS; attempt++) {
    const release = await findReleaseForStatus(ctx.db, identity, version, null);
    if (release === null || release.visibility !== "public") throw notFound();
    const manifest = await readManifest(ctx.bucket, release);
    const manifestDigest = await releaseManifestDigest(manifest);
    const p = await pointer(ctx.db, release.id);
    const previous = p.key === null ? null : await load(ctx.bucket, p.key, manifestDigest);
    const revocation = revocationFor(release, p, previous?.doc ?? null);
    const body = composeAttestation({
      static: await staticResult(ctx.db, ctx.bucket, release, nowMs),
      semantic: await semanticResult(ctx.db, release.releaseDigest, deps.rubricVersion),
      semanticPlaceholder: SEMANTIC_ENGINE,
      reputation: await loadEligibility(ctx.db, { packageId: await packageId(ctx.db, release.id), releaseId: release.id, manifest }, deps.thresholds),
      rubricVersion: deps.rubricVersion,
      revocation,
      hold: release.state === "yanked" ? "status.release_yanked" : null,
    });
    const prev = previous?.doc ?? null;
    if (previous && prev && prev.sequence === p.sequence && prev.keyId === deps.activeKeyId?.trim() && sameBody(prev, body) && nowMs < Date.parse(prev.issuedAt) + ATTESTATION_REISSUE_SECONDS * 1000) {
      return respond(release, prev, previous.bytes, p.key!);
    }
    const signer = await deps.loadSigner();
    const floorMs = Math.max(Math.floor(nowMs / 1000) * 1000, prev ? Date.parse(prev.issuedAt) + 1000 : 0, p.issuedAtMs === null ? 0 : p.issuedAtMs + 1000, Date.parse(manifest.createdAt));
    const unsigned: UnsignedSecurityAttestation = {
      schemaVersion: SKILLX_SECURITY_ATTESTATION_SCHEMA_VERSION,
      identity: manifest.identity,
      version: manifest.version,
      releaseDigest: release.releaseDigest,
      manifestDigest,
      ...body,
      issuedAt: releaseTimestamp(new Date(floorMs)),
      expiresAt: releaseTimestamp(new Date(floorMs + ATTESTATION_LIFETIME_SECONDS * 1000)),
      sequence: Math.max(p.sequence ?? 0, prev?.sequence ?? 0) + 1,
      keyId: signer.keyId,
      signatureAlgorithm: RELEASE_SIGNATURE_ALGORITHM,
    };
    const doc = await signSecurityAttestation(unsigned, signer.privateKey);
    const bytes = canonicalJsonBytes(doc);
    const hex = await sha256Hex(bytes);
    const key = attestationKey(hex);
    await putCreateOnly(ctx.bucket, key, bytes, { sha256Hex: hex, contentType: "application/json", verifyExisting: true });
    const cas = await ctx.db
      .prepare("UPDATE package_releases SET attestation_sequence = ?, attestation_issued_at = ?, attestation_key = ? WHERE id = ? AND attestation_sequence IS ?")
      .bind(doc.sequence, Date.parse(doc.issuedAt), key, release.id, p.sequence)
      .run();
    if ((cas.meta.changes ?? 0) === 1) return respond(release, doc, bytes, key);
  }
  throw releaseError(503, "attestation.contended", "the attestation is being updated; retry shortly");
}

async function packageId(db: D1Database, releaseId: string): Promise<string> {
  const row = await db.prepare("SELECT package_id FROM package_releases WHERE id = ?").bind(releaseId).first<{ package_id: string }>();
  return row?.package_id ?? "";
}
