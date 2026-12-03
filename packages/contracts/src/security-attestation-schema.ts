/**
 * `skillx.security-attestation/v1` vocabulary and structural rules.
 *
 * A security attestation is the registry's signed, expiring, per-release
 * statement of a security assessment and reputation eligibility. It is
 * additive to `skillx.release/v1|v2` and `skillx.release-status/v1`: it names
 * exactly one release by `releaseDigest` + `manifestDigest`, never a package,
 * publisher, slug or URL. Every enum fails closed: an unknown value is
 * rejected even when correctly signed. Signing, verification and the
 * auto-trust decision live in `security-attestation.ts`; the contract is
 * documented in `docs/security-attestation-contract.md`.
 */

export const SKILLX_SECURITY_ATTESTATION_SCHEMA_VERSION = "skillx.security-attestation/v1";
/** Maximum `expiresAt - issuedAt`: 7 days. The registry re-signs daily with a 24 hour lifetime. */
export const SECURITY_ATTESTATION_MAX_LIFETIME_SECONDS = 7 * 24 * 60 * 60;
/** How far `issuedAt` may lie ahead of the consumer's clock. */
export const SECURITY_ATTESTATION_MAX_CLOCK_SKEW_SECONDS = 300;
export const SECURITY_ATTESTATION_MAX_FINDINGS = 64;
export const SECURITY_ATTESTATION_MAX_REASON_CODES = 32;
export const SECURITY_ATTESTATION_MAX_ENGINES = 8;
/** Path of a finding: a tree path from the manifest, at most this many UTF-8 bytes. */
export const SECURITY_ATTESTATION_MAX_PATH_BYTES = 512;

/** Ordered from least to most severe; `UNKNOWN` is outside the order and never "safe". */
export const RISK_LEVELS = ["LOW", "MEDIUM", "HIGH", "CRITICAL", "UNKNOWN"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];
export const SEVERITY_ORDER: readonly RiskLevel[] = ["LOW", "MEDIUM", "HIGH", "CRITICAL"];

/** The threat model's categories (docs/security-attestation-contract.md#threat-categories). */
export const THREAT_CATEGORIES = [
  "prompt_injection",
  "credential_access",
  "data_exfiltration",
  "destructive_write",
  "privilege_escalation",
  "hidden_instructions",
  "persistence",
  "remote_dependency",
  "unsafe_script",
  "network_behavior",
] as const;
export type ThreatCategory = (typeof THREAT_CATEGORIES)[number];

/** `complete`: every file and declared dependency was assessed by every engine. */
export const COVERAGE_LEVELS = ["complete", "partial", "none"] as const;
export type CoverageLevel = (typeof COVERAGE_LEVELS)[number];

/** Ordinal, not a calibrated probability. */
export const CONFIDENCE_LEVELS = ["low", "medium", "high"] as const;
export type ConfidenceLevel = (typeof CONFIDENCE_LEVELS)[number];

export const ENGINE_KINDS = ["static", "semantic"] as const;
export type EngineKind = (typeof ENGINE_KINDS)[number];
export const ENGINE_OUTCOMES = ["completed", "failed", "not_run"] as const;
export type EngineOutcome = (typeof ENGINE_OUTCOMES)[number];

/**
 * `trusted`: eligible for auto-trust (still only with a fresh `published`
 * status). `untrusted`: assessed or pending, not eligible. `revoked`: trust
 * withdrawn for this release; terminal for its `manifestDigest`.
 */
export const ATTESTATION_VERDICTS = ["trusted", "untrusted", "revoked"] as const;
export type AttestationVerdict = (typeof ATTESTATION_VERDICTS)[number];

/** Allowed verdict changes between consecutive attestations of one release. */
export const ATTESTATION_VERDICT_TRANSITIONS: Readonly<Record<AttestationVerdict, readonly AttestationVerdict[]>> = {
  trusted: ["trusted", "untrusted", "revoked"],
  untrusted: ["trusted", "untrusted", "revoked"],
  revoked: ["revoked"],
};

/** Lowercase dotted codes, e.g. `static.shell_injection`, `reputation.below_threshold`. */
export const REASON_CODE_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,3}$/;
/** Engine id, version and model revision strings. */
export const ENGINE_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,127}$/;
/** `policyVersion` and `rubricVersion`. */
export const POLICY_VERSION_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface AttestationFinding {
  category: ThreatCategory;
  severity: Exclude<RiskLevel, "UNKNOWN">;
  engine: EngineKind;
  ruleId: string;
  /** Tree path of the evidence, when it is file-scoped. Never content. */
  path?: string;
}

export interface AttestationEngine {
  kind: EngineKind;
  id: string;
  version: string;
  outcome: EngineOutcome;
  /** Resolved provider model revision; semantic engines only, omitted when not run. */
  modelRevision?: string;
}

export interface AttestationAssessment {
  riskLevel: RiskLevel;
  coverage: CoverageLevel;
  confidence: ConfidenceLevel;
  engines: AttestationEngine[];
  findings: AttestationFinding[];
  reasonCodes: string[];
  policyVersion: string;
  rubricVersion: string;
}

export interface AttestationReputation {
  eligible: boolean;
  publisherVerified: boolean;
  /** Composite leaderboard score in basis points (0..10000); a signal, never proof of safety. */
  compositeScoreBp: number;
  reasonCodes: string[];
}

export interface UnsignedSecurityAttestation {
  schemaVersion: typeof SKILLX_SECURITY_ATTESTATION_SCHEMA_VERSION;
  /** The manifest's `identity`, e.g. `@publisher/review-guardrails`. */
  identity: string;
  version: string;
  releaseDigest: string;
  manifestDigest: string;
  verdict: AttestationVerdict;
  assessment: AttestationAssessment;
  reputation: AttestationReputation;
  issuedAt: string;
  expiresAt: string;
  /** Strictly increasing per `manifestDigest`, starting at 1. */
  sequence: number;
  keyId: string;
  signatureAlgorithm: "ed25519";
}

export interface SkillxSecurityAttestation extends UnsignedSecurityAttestation {
  signature: string;
}

export const SECURITY_ATTESTATION_CODES = {
  nonCanonical: "attestation.non_canonical",
  unknownValue: "attestation.unknown_value",
  invalidLifetime: "attestation.invalid_lifetime",
  inconsistent: "attestation.inconsistent",
  identityMismatch: "attestation.identity_mismatch",
  digestMismatch: "attestation.digest_mismatch",
  manifestMismatch: "attestation.manifest_mismatch",
  issuedBeforeRelease: "attestation.issued_before_release",
  notYetValid: "attestation.not_yet_valid",
  expired: "attestation.expired",
  rollback: "attestation.rollback",
  conflict: "attestation.conflict",
  issuedAtRegression: "attestation.issued_at_regression",
  invalidTransition: "attestation.invalid_transition",
} as const;

/** Reasons `decideAutoTrust` refuses, in precedence order. */
export const AUTO_TRUST_DENIALS = {
  statusMismatch: "deny.status_mismatch",
  releaseNotPublished: "deny.release_not_published",
  revoked: "deny.revoked",
  notTrusted: "deny.not_trusted",
} as const;

export const isOneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (values as readonly string[]).includes(value);

export function severityRank(level: RiskLevel): number {
  return SEVERITY_ORDER.indexOf(level);
}
