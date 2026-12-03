/**
 * The registry side of the asynchronous Jev (System One) semantic assessment.
 * SkillX never calls a model itself and holds no provider credentials: an
 * operator-run assessment runner, configured with the Jev provider, pulls the
 * queue, downloads each public artifact through the normal read API, assesses
 * it as untrusted data with no tools, network or secrets, and posts a typed
 * result back. Both endpoints are admin only (`X-Admin-Secret`).
 *
 * - `GET /api/v1/admin/assessments/pending?limit=`: public, published
 *   releases whose tree has no semantic result for the current rubric,
 *   oldest first (idempotent: a tree is listed once for all its releases).
 * - `POST /api/v1/admin/assessments`: record one result. Validated strictly;
 *   findings carry rule and path only (no content). A `failed` or `not_run`
 *   result is recorded too and keeps the release untrusted. Re-posting
 *   replaces the result for the same engine version and rubric.
 */
import { CONFIDENCE_LEVELS, COVERAGE_LEVELS, ENGINE_OUTCOMES, ENGINE_TOKEN_PATTERN, REASON_CODE_PATTERN, SECURITY_ATTESTATION_MAX_FINDINGS, SECURITY_ATTESTATION_MAX_PATH_BYTES, SECURITY_ATTESTATION_MAX_REASON_CODES, SEVERITY_ORDER, THREAT_CATEGORIES, isOneOf } from "@skillx/contracts";
import type { AttestationFinding } from "@skillx/contracts";
import { RELEASE_DIGEST_PATTERN } from "@skillx/contracts";
import { invalidRequest } from "~/lib/releases/release-state-http";
import type { EngineResult } from "./attestation-compose";
import { putResult } from "./assessment-store";

export const MAX_PENDING = 100;
export const ASSESSMENT_FIELDS: ReadonlySet<string> = new Set(["releaseDigest", "engineId", "engineVersion", "modelRevision", "outcome", "coverage", "confidence", "findings", "reasonCodes"]);
const FINDING_FIELDS = new Set(["category", "severity", "engine", "ruleId", "path"]);

export interface PendingRelease {
  identity: string;
  version: string;
  releaseDigest: string;
  artifactPath: string;
}

export async function listPending(db: D1Database, rubricVersion: string, limit: number): Promise<PendingRelease[]> {
  const { results } = await db
    .prepare(
      `SELECT p.name AS identity, r.version, r.release_digest AS digest
         FROM package_releases r JOIN packages p ON p.id = r.package_id JOIN publishers pub ON pub.id = p.publisher_id
        WHERE r.release_state = 'published' AND p.visibility = 'public' AND p.deleted_at IS NULL AND pub.state = 'active' AND r.release_digest IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM release_assessments a WHERE a.release_digest = r.release_digest AND a.engine_kind = 'semantic' AND a.rubric_version = ?)
          AND r.id = (SELECT r2.id FROM package_releases r2 WHERE r2.release_digest = r.release_digest AND r2.release_state = 'published' ORDER BY r2.created_at, r2.id LIMIT 1)
        ORDER BY r.created_at, r.id LIMIT ?`,
    )
    .bind(rubricVersion, limit)
    .all<{ identity: string; version: string; digest: string }>();
  return results.map((r) => ({
    identity: r.identity,
    version: r.version,
    releaseDigest: r.digest,
    artifactPath: `/api/v1/releases/${r.digest}/artifact?package=${encodeURIComponent(r.identity)}&version=${encodeURIComponent(r.version)}`,
  }));
}

function token(value: unknown, name: string, pattern: RegExp): string {
  if (typeof value !== "string" || !pattern.test(value)) throw invalidRequest(`${name} must match ${pattern.source}`);
  return value;
}

function reasonCodes(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > SECURITY_ATTESTATION_MAX_REASON_CODES) throw invalidRequest(`reasonCodes must be an array of at most ${SECURITY_ATTESTATION_MAX_REASON_CODES}`);
  return [...new Set(value.map((c, i) => token(c, `reasonCodes[${i}]`, REASON_CODE_PATTERN)))].sort();
}

function finding(value: unknown, i: number): AttestationFinding {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidRequest(`findings[${i}] must be an object`);
  const f = value as Record<string, unknown>;
  const unknown = Object.keys(f).filter((k) => !FINDING_FIELDS.has(k));
  if (unknown.length > 0) throw invalidRequest(`findings[${i}] unknown field: ${unknown.join(", ")}`);
  if (!isOneOf(THREAT_CATEGORIES, f.category)) throw invalidRequest(`findings[${i}].category must be one of: ${THREAT_CATEGORIES.join(", ")}`);
  if (!isOneOf(SEVERITY_ORDER, f.severity)) throw invalidRequest(`findings[${i}].severity must be one of: ${SEVERITY_ORDER.join(", ")}`);
  if (f.engine !== undefined && f.engine !== "semantic") throw invalidRequest(`findings[${i}].engine must be semantic`);
  const out: AttestationFinding = { category: f.category, severity: f.severity as AttestationFinding["severity"], engine: "semantic", ruleId: token(f.ruleId, `findings[${i}].ruleId`, REASON_CODE_PATTERN) };
  if (f.path !== undefined) {
    if (typeof f.path !== "string" || f.path.length === 0 || new TextEncoder().encode(f.path).length > SECURITY_ATTESTATION_MAX_PATH_BYTES) throw invalidRequest(`findings[${i}].path must be 1..${SECURITY_ATTESTATION_MAX_PATH_BYTES} UTF-8 bytes`);
    out.path = f.path;
  }
  return out;
}

/** Validates a posted result into an engine result. Throws 400 on anything unexpected. */
export function parseSemanticResult(body: Record<string, unknown>): { releaseDigest: string; result: EngineResult } {
  const releaseDigest = token(body.releaseDigest, "releaseDigest", RELEASE_DIGEST_PATTERN);
  if (!isOneOf(ENGINE_OUTCOMES, body.outcome)) throw invalidRequest(`outcome must be one of: ${ENGINE_OUTCOMES.join(", ")}`);
  if (!isOneOf(COVERAGE_LEVELS, body.coverage)) throw invalidRequest(`coverage must be one of: ${COVERAGE_LEVELS.join(", ")}`);
  if (body.confidence !== undefined && !isOneOf(CONFIDENCE_LEVELS, body.confidence)) throw invalidRequest(`confidence must be one of: ${CONFIDENCE_LEVELS.join(", ")}`);
  const completed = body.outcome === "completed";
  if (!completed && body.coverage === "complete") throw invalidRequest("coverage cannot be complete unless outcome is completed");
  const modelRevision = completed ? token(body.modelRevision, "modelRevision", ENGINE_TOKEN_PATTERN) : body.modelRevision === undefined ? undefined : token(body.modelRevision, "modelRevision", ENGINE_TOKEN_PATTERN);
  if (body.findings !== undefined && (!Array.isArray(body.findings) || body.findings.length > SECURITY_ATTESTATION_MAX_FINDINGS)) {
    throw invalidRequest(`findings must be an array of at most ${SECURITY_ATTESTATION_MAX_FINDINGS}`);
  }
  const findings = ((body.findings as unknown[] | undefined) ?? []).map(finding);
  return {
    releaseDigest,
    result: {
      engine: {
        kind: "semantic",
        id: token(body.engineId, "engineId", ENGINE_TOKEN_PATTERN),
        version: token(body.engineVersion, "engineVersion", ENGINE_TOKEN_PATTERN),
        outcome: body.outcome,
        ...(modelRevision === undefined ? {} : { modelRevision }),
      },
      coverage: body.coverage,
      findings,
      reasonCodes: reasonCodes(body.reasonCodes),
    },
  };
}

/** Records a result for a tree that has a public published release; otherwise 404. */
export async function recordSemanticResult(db: D1Database, rubricVersion: string, parsed: ReturnType<typeof parseSemanticResult>, nowMs: number): Promise<boolean> {
  const known = await db
    .prepare("SELECT 1 AS ok FROM package_releases r JOIN packages p ON p.id = r.package_id WHERE r.release_digest = ? AND p.visibility = 'public' LIMIT 1")
    .bind(parsed.releaseDigest)
    .first<{ ok: number }>();
  if (!known) return false;
  await putResult(db, parsed.releaseDigest, rubricVersion, parsed.result, nowMs);
  return true;
}
