/**
 * Structural and consistency validation of `skillx.security-attestation/v1`.
 * Never throws on any input. Consistency rules make an internally
 * contradictory document (e.g. `trusted` with partial coverage) invalid even
 * when correctly signed, so no consumer has to re-derive them.
 */

import { checkCanonicalValue, checkFields, checkSignatureMembers, isReleaseTimestamp, timestampMs } from "./release-signature";
import {
  ATTESTATION_VERDICTS,
  CONFIDENCE_LEVELS,
  COVERAGE_LEVELS,
  ENGINE_KINDS,
  ENGINE_OUTCOMES,
  ENGINE_TOKEN_PATTERN,
  POLICY_VERSION_PATTERN,
  REASON_CODE_PATTERN,
  RISK_LEVELS,
  SECURITY_ATTESTATION_CODES as C,
  SECURITY_ATTESTATION_MAX_ENGINES,
  SECURITY_ATTESTATION_MAX_FINDINGS,
  SECURITY_ATTESTATION_MAX_LIFETIME_SECONDS,
  SECURITY_ATTESTATION_MAX_PATH_BYTES,
  SECURITY_ATTESTATION_MAX_REASON_CODES,
  SEVERITY_ORDER,
  SKILLX_SECURITY_ATTESTATION_SCHEMA_VERSION as SCHEMA,
  THREAT_CATEGORIES,
  isOneOf,
  severityRank,
} from "./security-attestation-schema";
import type { AttestationEngine, AttestationFinding, RiskLevel } from "./security-attestation-schema";
import { isPlainObject, issue, validationFail, validationOk } from "./validation";
import type { ValidationIssue, ValidationResult } from "./validation";
import { RELEASE_DIGEST_PATTERN } from "./verification-evidence";

const TOP = ["schemaVersion", "identity", "version", "releaseDigest", "manifestDigest", "verdict", "assessment", "reputation", "issuedAt", "expiresAt", "sequence", "keyId", "signatureAlgorithm"] as const;
const ASSESSMENT = ["riskLevel", "coverage", "confidence", "engines", "findings", "reasonCodes", "policyVersion", "rubricVersion"] as const;
const REPUTATION = ["eligible", "publisherVerified", "compositeScoreBp", "reasonCodes"] as const;
const FINDING = ["category", "severity", "engine", "ruleId"] as const;
const ENGINE = ["kind", "id", "version", "outcome"] as const;
const IDENTITY_PATTERN = /^@[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,127}$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

function enumField(obj: Record<string, unknown>, key: string, values: readonly string[], path: string, issues: ValidationIssue[]): void {
  if (key in obj && !isOneOf(values, obj[key])) issues.push(issue(path, C.unknownValue, `must be one of: ${values.join(", ")}`));
}

function pattern(value: unknown, re: RegExp, path: string, issues: ValidationIssue[]): void {
  if (typeof value !== "string" || !re.test(value)) issues.push(issue(path, "pattern", `must match ${re.source}`));
}

function reasonCodes(value: unknown, path: string, issues: ValidationIssue[]): void {
  if (!Array.isArray(value)) return void issues.push(issue(path, "type", "must be an array"));
  if (value.length > SECURITY_ATTESTATION_MAX_REASON_CODES) issues.push(issue(path, "length", `at most ${SECURITY_ATTESTATION_MAX_REASON_CODES}`));
  value.forEach((code, i) => pattern(code, REASON_CODE_PATTERN, `${path}[${i}]`, issues));
  for (let i = 1; i < value.length; i++) {
    if (!(String(value[i - 1]) < String(value[i]))) return void issues.push(issue(path, "order", "must be sorted ascending without duplicates"));
  }
}

function list(value: unknown, path: string, max: number, issues: ValidationIssue[]): Record<string, unknown>[] {
  if (!Array.isArray(value)) return issues.push(issue(path, "type", "must be an array")), [];
  if (value.length > max) issues.push(issue(path, "length", `at most ${max}`));
  return value.filter((v, i) => isPlainObject(v) || (issues.push(issue(`${path}[${i}]`, "type", "must be an object")), false)) as Record<string, unknown>[];
}

function checkFinding(f: Record<string, unknown>, path: string, issues: ValidationIssue[]): void {
  checkFields(f, FINDING, path, SCHEMA, issues, ["path"]);
  enumField(f, "category", THREAT_CATEGORIES, `${path}.category`, issues);
  enumField(f, "severity", SEVERITY_ORDER, `${path}.severity`, issues);
  enumField(f, "engine", ENGINE_KINDS, `${path}.engine`, issues);
  pattern(f.ruleId, REASON_CODE_PATTERN, `${path}.ruleId`, issues);
  if ("path" in f) {
    const bytes = typeof f.path === "string" ? new TextEncoder().encode(f.path).length : 0;
    if (bytes === 0 || bytes > SECURITY_ATTESTATION_MAX_PATH_BYTES) issues.push(issue(`${path}.path`, "length", `must be 1..${SECURITY_ATTESTATION_MAX_PATH_BYTES} UTF-8 bytes`));
  }
}

function checkEngine(e: Record<string, unknown>, path: string, issues: ValidationIssue[]): void {
  checkFields(e, ENGINE, path, SCHEMA, issues, ["modelRevision"]);
  enumField(e, "kind", ENGINE_KINDS, `${path}.kind`, issues);
  enumField(e, "outcome", ENGINE_OUTCOMES, `${path}.outcome`, issues);
  pattern(e.id, ENGINE_TOKEN_PATTERN, `${path}.id`, issues);
  pattern(e.version, ENGINE_TOKEN_PATTERN, `${path}.version`, issues);
  const needsModel = e.kind === "semantic" && e.outcome === "completed";
  if ("modelRevision" in e) {
    pattern(e.modelRevision, ENGINE_TOKEN_PATTERN, `${path}.modelRevision`, issues);
    if (e.kind !== "semantic") issues.push(issue(`${path}.modelRevision`, C.inconsistent, "only semantic engines name a model"));
  } else if (needsModel) {
    issues.push(issue(`${path}.modelRevision`, "required", "a completed semantic engine names its model revision"));
  }
}

/** Cross-field rules; run only when every member is structurally valid. */
function checkConsistency(doc: Record<string, any>, issues: ValidationIssue[]): void {
  const a = doc.assessment;
  const engines = a.engines as AttestationEngine[];
  const findings = a.findings as AttestationFinding[];
  const risk = a.riskLevel as RiskLevel;
  const worst = findings.reduce((m, f) => Math.max(m, severityRank(f.severity)), -1);
  const bad = (path: string, message: string) => issues.push(issue(path, C.inconsistent, message));
  const keys = engines.map((e) => `${e.kind}/${e.id}`);
  if (new Set(keys).size !== keys.length) bad("assessment.engines", "names an engine twice");
  if (risk === "UNKNOWN" ? worst >= severityRank("HIGH") : severityRank(risk) < worst) {
    bad("assessment.riskLevel", "is lower than the most severe finding; deterministic findings are never lowered");
  }
  if (a.coverage !== "complete" && (risk === "LOW" || risk === "MEDIUM")) {
    bad("assessment.riskLevel", "incomplete coverage is UNKNOWN unless findings prove HIGH or CRITICAL");
  }
  if (a.coverage === "complete" && !engines.every((e) => e.outcome === "completed")) {
    bad("assessment.coverage", "cannot be complete while an engine did not complete");
  }
  if (doc.reputation.eligible && !doc.reputation.publisherVerified) bad("reputation.eligible", "requires a verified publisher");
  if (doc.verdict !== "trusted") return;
  const completed = (kind: string) => engines.some((e) => e.kind === kind && e.outcome === "completed");
  if (risk !== "LOW" || a.coverage !== "complete" || worst > severityRank("LOW")) bad("verdict", "trusted requires LOW risk, complete coverage and no finding above LOW");
  if (!completed("static") || !completed("semantic")) bad("verdict", "trusted requires a completed static and a completed semantic engine");
  if (!doc.reputation.eligible) bad("verdict", "trusted requires reputation eligibility");
}

function collect(input: unknown, requireSignature: boolean): ValidationIssue[] {
  if (!isPlainObject(input)) return [issue("", "type", "security attestation must be an object")];
  const issues: ValidationIssue[] = [];
  if (!checkCanonicalValue(input, issues)) return issues;
  checkFields(input, requireSignature ? [...TOP, "signature"] : TOP, "", SCHEMA, issues);
  if (input.schemaVersion !== SCHEMA) issues.push(issue("schemaVersion", "unsupported_value", `must equal '${SCHEMA}'`));
  pattern(input.identity, IDENTITY_PATTERN, "identity", issues);
  pattern(input.version, VERSION_PATTERN, "version", issues);
  pattern(input.releaseDigest, RELEASE_DIGEST_PATTERN, "releaseDigest", issues);
  pattern(input.manifestDigest, RELEASE_DIGEST_PATTERN, "manifestDigest", issues);
  enumField(input, "verdict", ATTESTATION_VERDICTS, "verdict", issues);
  const a = input.assessment;
  if (!isPlainObject(a)) issues.push(issue("assessment", "type", "must be an object"));
  else {
    checkFields(a, ASSESSMENT, "assessment", SCHEMA, issues);
    enumField(a, "riskLevel", RISK_LEVELS, "assessment.riskLevel", issues);
    enumField(a, "coverage", COVERAGE_LEVELS, "assessment.coverage", issues);
    enumField(a, "confidence", CONFIDENCE_LEVELS, "assessment.confidence", issues);
    const engines = list(a.engines, "assessment.engines", SECURITY_ATTESTATION_MAX_ENGINES, issues);
    engines.forEach((e, i) => checkEngine(e, `assessment.engines[${i}]`, issues));
    list(a.findings, "assessment.findings", SECURITY_ATTESTATION_MAX_FINDINGS, issues).forEach((f, i) => checkFinding(f, `assessment.findings[${i}]`, issues));
    reasonCodes(a.reasonCodes, "assessment.reasonCodes", issues);
    pattern(a.policyVersion, POLICY_VERSION_PATTERN, "assessment.policyVersion", issues);
    pattern(a.rubricVersion, POLICY_VERSION_PATTERN, "assessment.rubricVersion", issues);
  }
  const r = input.reputation;
  if (!isPlainObject(r)) issues.push(issue("reputation", "type", "must be an object"));
  else {
    checkFields(r, REPUTATION, "reputation", SCHEMA, issues);
    for (const k of ["eligible", "publisherVerified"] as const) if (typeof r[k] !== "boolean") issues.push(issue(`reputation.${k}`, "type", "must be a boolean"));
    if (!Number.isSafeInteger(r.compositeScoreBp) || (r.compositeScoreBp as number) > 10000) issues.push(issue("reputation.compositeScoreBp", "type", "must be an integer 0..10000"));
    reasonCodes(r.reasonCodes, "reputation.reasonCodes", issues);
  }
  const issuedOk = isReleaseTimestamp(input.issuedAt);
  const expiresOk = isReleaseTimestamp(input.expiresAt);
  if (!issuedOk) issues.push(issue("issuedAt", "format", "must be an RFC 3339 UTC timestamp with whole seconds"));
  if (!expiresOk) issues.push(issue("expiresAt", "format", "must be an RFC 3339 UTC timestamp with whole seconds"));
  if (issuedOk && expiresOk) {
    const life = (timestampMs(input.expiresAt as string) - timestampMs(input.issuedAt as string)) / 1000;
    if (life <= 0 || life > SECURITY_ATTESTATION_MAX_LIFETIME_SECONDS) issues.push(issue("expiresAt", C.invalidLifetime, "must be after issuedAt and at most 7 days later"));
  }
  if (!Number.isSafeInteger(input.sequence) || (input.sequence as number) < 1) issues.push(issue("sequence", "type", "must be a positive safe integer"));
  checkSignatureMembers(input, requireSignature, issues);
  if (issues.length === 0) checkConsistency(input, issues);
  return issues;
}

/** Validates a signed attestation (structure and consistency, not the signature). */
export function validateSecurityAttestation(input: unknown): ValidationResult {
  const issues = collect(input, true);
  return issues.length === 0 ? validationOk() : validationFail(issues);
}

/** Validates an attestation before signing; `signature` must be absent. */
export function validateUnsignedSecurityAttestation(input: unknown): ValidationResult {
  const issues = collect(input, false);
  return issues.length === 0 ? validationOk() : validationFail(issues);
}
