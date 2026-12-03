/**
 * Signing, verification and the auto-trust decision for
 * `skillx.security-attestation/v1` (`security-attestation-schema.ts`).
 *
 * Same canonical bytes, Ed25519 rules, freshness and per-`manifestDigest`
 * sequence anti-rollback as `skillx.release-status/v1`. An attestation is
 * never evidence on its own: `decideAutoTrust` also needs the release's
 * verified, unexpired status, and every hard denial (status mismatch, a state
 * other than `published`, `revoked`) wins over any verdict or reputation.
 * Nothing here grants a runtime capability.
 */

import { canonicalJsonBytes } from "./canonical-json";
import { releaseManifestDigest, validateReleaseManifest } from "./release-manifest";
import type { SkillxReleaseManifest } from "./release-manifest";
import { ReleaseManifestError, parseReceivedDocument, signPayload, timestampMs, verifyPayload } from "./release-signature";
import type { ReleasePublicKeys } from "./release-signature";
import { validateReleaseStatus } from "./release-status";
import type { SkillxReleaseStatus } from "./release-status";
import {
  ATTESTATION_VERDICT_TRANSITIONS,
  AUTO_TRUST_DENIALS,
  SECURITY_ATTESTATION_CODES as C,
  SECURITY_ATTESTATION_MAX_CLOCK_SKEW_SECONDS,
} from "./security-attestation-schema";
import type { SkillxSecurityAttestation, UnsignedSecurityAttestation } from "./security-attestation-schema";
import { validateSecurityAttestation, validateUnsignedSecurityAttestation } from "./security-attestation-validate";
import { issue, validationFail, validationOk } from "./validation";
import type { ValidationResult } from "./validation";

export interface SecurityAttestationVerifyOptions {
  /** The verified release manifest the attestation must describe. */
  manifest: SkillxReleaseManifest;
  now: Date;
  /** The attestation this consumer last accepted for the same manifest, if any. */
  previous?: SkillxSecurityAttestation | null;
}

/** The exact bytes an attestation signature covers. */
export function securityAttestationSigningPayload(doc: UnsignedSecurityAttestation | SkillxSecurityAttestation): Uint8Array<ArrayBuffer> {
  const { signature: _signature, ...payload } = doc as Partial<SkillxSecurityAttestation>;
  return canonicalJsonBytes(payload);
}

/** Signs a valid unsigned attestation. Throws `ReleaseManifestError` when it or the key is invalid. */
export async function signSecurityAttestation(doc: UnsignedSecurityAttestation, privateKey: CryptoKey): Promise<SkillxSecurityAttestation> {
  const result = validateUnsignedSecurityAttestation(doc);
  if (!result.valid) throw new ReleaseManifestError("invalid security attestation", result.issues);
  return { ...doc, signature: await signPayload(securityAttestationSigningPayload(doc), privateKey) };
}

const fail = (path: string, code: string, message: string): ValidationResult => validationFail([issue(path, code, message)]);

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function checkPrevious(doc: SkillxSecurityAttestation, payload: Uint8Array, previous: SkillxSecurityAttestation, manifestDigest: string): ValidationResult {
  const prior = validateSecurityAttestation(previous);
  if (!prior.valid || previous.manifestDigest !== manifestDigest) {
    throw new ReleaseManifestError("previous attestation is not an accepted attestation of this release manifest", prior.issues);
  }
  if (doc.sequence < previous.sequence) return fail("sequence", C.rollback, `is lower than the last accepted sequence ${previous.sequence}`);
  if (doc.sequence === previous.sequence) {
    return sameBytes(payload, securityAttestationSigningPayload(previous))
      ? validationOk()
      : fail("sequence", C.conflict, `differs from the accepted attestation with sequence ${previous.sequence}`);
  }
  if (timestampMs(doc.issuedAt) <= timestampMs(previous.issuedAt)) {
    return fail("issuedAt", C.issuedAtRegression, `must be after the last accepted issuedAt ${previous.issuedAt}`);
  }
  if (!ATTESTATION_VERDICT_TRANSITIONS[previous.verdict].includes(doc.verdict)) {
    return fail("verdict", C.invalidTransition, `cannot follow ${previous.verdict}`);
  }
  return validationOk();
}

/**
 * Verifies a received attestation for `options.manifest`, in this order:
 * canonical bytes, structure and consistency, identity/version, release
 * digest, manifest digest, issued-before-release, signature, not-yet-valid,
 * expiry, then against `options.previous` rollback, conflict, issuedAt
 * regression and verdict transition. Never throws for `document`.
 */
export async function verifySecurityAttestation(
  document: string | Uint8Array,
  publicKeys: ReleasePublicKeys,
  options: SecurityAttestationVerifyOptions,
): Promise<ValidationResult> {
  const manifestResult = validateReleaseManifest(options.manifest);
  if (!manifestResult.valid) throw new ReleaseManifestError("manifest option is not a valid release manifest", manifestResult.issues);
  const now = options.now instanceof Date ? options.now.getTime() : Number.NaN;
  if (!Number.isFinite(now)) throw new ReleaseManifestError("now option must be a valid Date");
  const manifestDigest = await releaseManifestDigest(options.manifest);

  const parsed = parseReceivedDocument(document, C.nonCanonical);
  if (!("value" in parsed)) return parsed;
  const structure = validateSecurityAttestation(parsed.value);
  if (!structure.valid) return structure;
  const doc = parsed.value as SkillxSecurityAttestation;
  if (doc.identity !== options.manifest.identity || doc.version !== options.manifest.version) {
    return fail("identity", C.identityMismatch, "names another package or version");
  }
  if (doc.releaseDigest !== options.manifest.releaseDigest) return fail("releaseDigest", C.digestMismatch, "describes another release tree");
  if (doc.manifestDigest !== manifestDigest) return fail("manifestDigest", C.manifestMismatch, "describes another release manifest");
  if (timestampMs(doc.issuedAt) < timestampMs(options.manifest.createdAt)) {
    return fail("issuedAt", C.issuedBeforeRelease, `is before the manifest createdAt ${options.manifest.createdAt}`);
  }
  const payload = securityAttestationSigningPayload(doc);
  const failure = await verifyPayload(payload, doc.signature, doc.keyId, publicKeys);
  if (failure !== null) return validationFail([failure]);
  if (timestampMs(doc.issuedAt) > now + SECURITY_ATTESTATION_MAX_CLOCK_SKEW_SECONDS * 1000) {
    return fail("issuedAt", C.notYetValid, `is more than ${SECURITY_ATTESTATION_MAX_CLOCK_SKEW_SECONDS} seconds ahead of the consumer's clock`);
  }
  if (now > timestampMs(doc.expiresAt)) return fail("expiresAt", C.expired, `expired at ${doc.expiresAt}`);
  const previous = options.previous;
  return previous === undefined || previous === null ? validationOk() : checkPrevious(doc, payload, previous, manifestDigest);
}

export type AutoTrustDecision = { trusted: true } | { trusted: false; reason: (typeof AUTO_TRUST_DENIALS)[keyof typeof AUTO_TRUST_DENIALS] };

/**
 * The registry-side half of auto-trust. Both inputs must already have passed
 * `verifyReleaseStatus` and `verifySecurityAttestation` for the same manifest
 * at the same `now`. Returns `trusted: true` only for a `trusted` attestation
 * of a `published` release; the consumer's own policy may still refuse.
 */
export function decideAutoTrust(attestation: SkillxSecurityAttestation, status: SkillxReleaseStatus): AutoTrustDecision {
  if (
    !validateReleaseStatus(status).valid ||
    !validateSecurityAttestation(attestation).valid ||
    status.manifestDigest !== attestation.manifestDigest ||
    status.releaseDigest !== attestation.releaseDigest
  ) {
    return { trusted: false, reason: AUTO_TRUST_DENIALS.statusMismatch };
  }
  if (status.state !== "published") return { trusted: false, reason: AUTO_TRUST_DENIALS.releaseNotPublished };
  if (attestation.verdict === "revoked") return { trusted: false, reason: AUTO_TRUST_DENIALS.revoked };
  if (attestation.verdict !== "trusted") return { trusted: false, reason: AUTO_TRUST_DENIALS.notTrusted };
  return { trusted: true };
}
