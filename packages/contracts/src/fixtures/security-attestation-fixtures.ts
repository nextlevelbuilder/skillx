/**
 * `skillx.security-attestation/v1` fixtures for the full release of
 * `release-fixtures.ts`. The signed cross-language vectors in
 * `security-attestation-v1.json` are built from them.
 */

import type { UnsignedSecurityAttestation } from "../security-attestation-schema";
import { RELEASE_FIXTURE_KEY_ID, RELEASE_MANIFEST_FIXTURE } from "./release-fixtures";
import { RELEASE_FIXTURE_MANIFEST_DIGEST } from "./release-status-fixtures";

/** A trusted attestation: LOW risk, complete coverage by both engines, eligible reputation. */
export const SECURITY_ATTESTATION_TRUSTED_FIXTURE: UnsignedSecurityAttestation = {
  schemaVersion: "skillx.security-attestation/v1",
  identity: RELEASE_MANIFEST_FIXTURE.identity,
  version: RELEASE_MANIFEST_FIXTURE.version,
  releaseDigest: RELEASE_MANIFEST_FIXTURE.releaseDigest,
  manifestDigest: RELEASE_FIXTURE_MANIFEST_DIGEST,
  verdict: "trusted",
  assessment: {
    riskLevel: "LOW",
    coverage: "complete",
    confidence: "high",
    engines: [
      { kind: "static", id: "skillx-content-scanner", version: "1", outcome: "completed" },
      { kind: "semantic", id: "jev-system-one", version: "skill-security.1", outcome: "completed", modelRevision: "jev-2026-10-01" },
    ],
    findings: [{ category: "unsafe_script", severity: "LOW", engine: "static", ruleId: "static.declared_script", path: "scripts/check.sh" }],
    reasonCodes: ["assessment.no_blocking_findings"],
    policyVersion: "trust-policy.1",
    rubricVersion: "skill-security.1",
  },
  reputation: { eligible: true, publisherVerified: true, compositeScoreBp: 8125, reasonCodes: ["reputation.eligible"] },
  issuedAt: "2026-10-13T05:00:00Z",
  expiresAt: "2026-10-14T05:00:00Z",
  sequence: 1,
  keyId: RELEASE_FIXTURE_KEY_ID,
  signatureAlgorithm: "ed25519",
};

/** The semantic engine has not run yet: coverage is partial, so the risk is UNKNOWN and nothing is trusted. */
export const SECURITY_ATTESTATION_PENDING_FIXTURE: UnsignedSecurityAttestation = {
  ...SECURITY_ATTESTATION_TRUSTED_FIXTURE,
  verdict: "untrusted",
  assessment: {
    ...SECURITY_ATTESTATION_TRUSTED_FIXTURE.assessment,
    riskLevel: "UNKNOWN",
    coverage: "partial",
    confidence: "low",
    engines: [
      { kind: "static", id: "skillx-content-scanner", version: "1", outcome: "completed" },
      { kind: "semantic", id: "jev-system-one", version: "skill-security.1", outcome: "not_run" },
    ],
    reasonCodes: ["assessment.semantic_pending"],
  },
};

/** Trust withdrawn the next day; terminal for this manifest. */
export const SECURITY_ATTESTATION_REVOKED_FIXTURE: UnsignedSecurityAttestation = {
  ...SECURITY_ATTESTATION_TRUSTED_FIXTURE,
  verdict: "revoked",
  assessment: { ...SECURITY_ATTESTATION_TRUSTED_FIXTURE.assessment, reasonCodes: ["revocation.incident_report"] },
  issuedAt: "2026-10-14T09:00:00Z",
  expiresAt: "2026-10-15T09:00:00Z",
  sequence: 2,
};
