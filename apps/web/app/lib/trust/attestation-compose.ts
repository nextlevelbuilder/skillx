/**
 * Combines the cached engine results and reputation into the verdict,
 * assessment and reputation members of a `skillx.security-attestation/v1`
 * document. Pure. Deterministic findings are kept as they are; a semantic
 * result can only add findings, never lower one. Anything short of complete
 * coverage by both engines is UNKNOWN (unless findings prove HIGH or
 * CRITICAL) and never trusted.
 */
import type { AttestationAssessment, AttestationEngine, AttestationFinding, AttestationReputation, AttestationVerdict, RiskLevel } from "@skillx/contracts";
import { SECURITY_ATTESTATION_MAX_FINDINGS, SECURITY_ATTESTATION_MAX_REASON_CODES, SEVERITY_ORDER, severityRank } from "@skillx/contracts";

export const TRUST_POLICY_VERSION = "trust-policy.1";
export const DEFAULT_RUBRIC_VERSION = "skill-security.1";

export interface EngineResult {
  engine: AttestationEngine;
  coverage: "complete" | "partial" | "none";
  findings: AttestationFinding[];
  reasonCodes: string[];
}

export interface ComposeInput {
  static: EngineResult;
  /** Null while no semantic result exists for the current rubric. */
  semantic: EngineResult | null;
  semanticPlaceholder: Omit<AttestationEngine, "outcome">;
  reputation: AttestationReputation;
  rubricVersion: string;
  /** A revocation reason code, e.g. `revocation.release_yanked`; null when nothing revokes. */
  revocation: string | null;
  /** A reason that blocks trust without revoking, e.g. `status.release_yanked` (a yank can be undone). */
  hold: string | null;
}

export interface ComposedBody {
  verdict: AttestationVerdict;
  assessment: AttestationAssessment;
  reputation: AttestationReputation;
}

const key = (f: AttestationFinding) => `${f.category}|${f.ruleId}|${f.path ?? ""}|${f.engine}`;

export function composeAttestation(input: ComposeInput): ComposedBody {
  const semantic = input.semantic ?? {
    engine: { ...input.semanticPlaceholder, outcome: "not_run" as const },
    coverage: "none" as const,
    findings: [],
    reasonCodes: ["assessment.semantic_pending"],
  };
  const engines = [input.static.engine, semantic.engine];
  const merged = new Map<string, AttestationFinding>();
  for (const f of [...input.static.findings, ...semantic.findings]) merged.set(key(f), f);
  const findings = [...merged.values()]
    .sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || key(a).localeCompare(key(b)))
    .slice(0, SECURITY_ATTESTATION_MAX_FINDINGS);
  const complete = engines.every((e) => e.outcome === "completed") && input.static.coverage === "complete" && semantic.coverage === "complete";
  const coverage = complete ? "complete" : input.static.engine.outcome === "completed" ? "partial" : "none";
  const worst = findings.reduce((m, f) => Math.max(m, severityRank(f.severity)), -1);
  let riskLevel: RiskLevel;
  if (worst >= severityRank("HIGH")) riskLevel = SEVERITY_ORDER[worst]!;
  else if (!complete) riskLevel = "UNKNOWN";
  else riskLevel = worst < 0 ? "LOW" : SEVERITY_ORDER[worst]!;
  const reasons = new Set([...input.static.reasonCodes, ...semantic.reasonCodes]);
  if (input.revocation !== null) reasons.add(input.revocation);
  if (input.hold !== null) reasons.add(input.hold);
  if (riskLevel === "LOW" && complete && reasons.size === 0) reasons.add("assessment.no_blocking_findings");
  const assessment: AttestationAssessment = {
    riskLevel,
    coverage,
    confidence: complete ? "medium" : "low",
    engines,
    findings,
    reasonCodes: [...reasons].sort().slice(0, SECURITY_ATTESTATION_MAX_REASON_CODES),
    policyVersion: TRUST_POLICY_VERSION,
    rubricVersion: input.rubricVersion,
  };
  const trusted = input.revocation === null && input.hold === null && riskLevel === "LOW" && complete && input.reputation.eligible;
  return { verdict: input.revocation !== null ? "revoked" : trusted ? "trusted" : "untrusted", assessment, reputation: input.reputation };
}
