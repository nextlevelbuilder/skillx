/**
 * Trust registry operations for reviewers (admin only, via `trust-admin-http.ts`):
 *
 * - `GET /api/v1/admin/trust-metrics`: assessment coverage, semantic queue
 *   size and age, engine outcomes, finding severities, issued attestations
 *   and revocations. Aggregates only; no content, no per-user data.
 * - `POST .../releases/:version/attestation/revoke` with
 *   `{"reason": "revocation.<code>"}`: withdraws trust for one release (an
 *   incident report, a false negative, a compromised key). The next read
 *   signs a terminal `revoked` attestation with a higher sequence.
 */
import { REASON_CODE_PATTERN } from "@skillx/contracts";
import { notFound, parsePackageIdentity, parseReleaseVersion } from "~/lib/releases/release-access";
import { invalidRequest } from "~/lib/releases/release-state-http";

export interface TrustMetrics {
  rubricVersion: string;
  publicPublishedTrees: number;
  staticAssessedTrees: number;
  semantic: Record<"completed" | "failed" | "not_run", number>;
  pendingSemanticTrees: number;
  oldestPendingAgeSeconds: number | null;
  findingsBySeverity: Record<"LOW" | "MEDIUM" | "HIGH" | "CRITICAL", number>;
  attestedReleases: number;
  revokedReleases: number;
}

const PUBLIC_TREES = `SELECT r.release_digest AS d, MIN(r.created_at) AS c FROM package_releases r JOIN packages p ON p.id = r.package_id JOIN publishers pub ON pub.id = p.publisher_id
  WHERE r.release_state = 'published' AND p.visibility = 'public' AND p.deleted_at IS NULL AND pub.state = 'active' AND r.release_digest IS NOT NULL GROUP BY r.release_digest`;

export async function trustMetrics(db: D1Database, rubricVersion: string, nowMs: number): Promise<TrustMetrics> {
  const n = async (q: string, ...b: unknown[]) => (await db.prepare(q).bind(...b).first<{ n: number | null }>())?.n ?? 0;
  const trees = await n(`SELECT COUNT(*) AS n FROM (${PUBLIC_TREES})`);
  const staticTrees = await n(`SELECT COUNT(*) AS n FROM (${PUBLIC_TREES}) t WHERE EXISTS (SELECT 1 FROM release_assessments a WHERE a.release_digest = t.d AND a.engine_kind = 'static')`);
  const pendingFilter = `FROM (${PUBLIC_TREES}) t WHERE NOT EXISTS (SELECT 1 FROM release_assessments a WHERE a.release_digest = t.d AND a.engine_kind = 'semantic' AND a.rubric_version = ?)`;
  const pending = await n(`SELECT COUNT(*) AS n ${pendingFilter}`, rubricVersion);
  const oldest = await n(`SELECT MIN(t.c) AS n ${pendingFilter}`, rubricVersion);
  const { results: outcomes } = await db
    .prepare("SELECT outcome, COUNT(*) AS n FROM release_assessments WHERE engine_kind = 'semantic' AND rubric_version = ? GROUP BY outcome")
    .bind(rubricVersion)
    .all<{ outcome: string; n: number }>();
  const semantic = { completed: 0, failed: 0, not_run: 0 };
  for (const o of outcomes) if (o.outcome in semantic) semantic[o.outcome as keyof typeof semantic] = o.n;
  const { results: severities } = await db
    .prepare("SELECT j.value ->> '$.severity' AS s, COUNT(*) AS n FROM release_assessments a, json_each(a.findings_json) j GROUP BY s")
    .all<{ s: string; n: number }>();
  const findingsBySeverity = { LOW: 0, MEDIUM: 0, HIGH: 0, CRITICAL: 0 };
  for (const s of severities) if (s.s in findingsBySeverity) findingsBySeverity[s.s as keyof typeof findingsBySeverity] = s.n;
  return {
    rubricVersion,
    publicPublishedTrees: trees,
    staticAssessedTrees: staticTrees,
    semantic,
    pendingSemanticTrees: pending,
    oldestPendingAgeSeconds: pending === 0 ? null : Math.max(0, Math.floor((nowMs - oldest) / 1000)),
    findingsBySeverity,
    attestedReleases: await n("SELECT COUNT(*) AS n FROM package_releases WHERE attestation_key IS NOT NULL"),
    revokedReleases: await n("SELECT COUNT(*) AS n FROM package_releases WHERE attestation_revoked_at IS NOT NULL"),
  };
}

export function parseRevocationReason(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("revocation.") || !REASON_CODE_PATTERN.test(value)) {
    throw invalidRequest("reason must be a code like revocation.incident_report");
  }
  return value;
}

/** Marks one release revoked. Idempotent: the first reason is kept. */
export async function revokeRelease(db: D1Database, params: Record<string, string | undefined>, reason: string, nowMs: number) {
  const identity = parsePackageIdentity(params.scope, params.slug);
  const version = parseReleaseVersion(params.version);
  const row = await db
    .prepare("SELECT r.id, r.attestation_revoked_reason AS reason FROM package_releases r JOIN packages p ON p.id = r.package_id WHERE p.name = ? AND r.version = ?")
    .bind(identity, version)
    .first<{ id: string; reason: string | null }>();
  if (!row) throw notFound();
  await db
    .prepare("UPDATE package_releases SET attestation_revoked_at = ?, attestation_revoked_reason = ? WHERE id = ? AND attestation_revoked_at IS NULL")
    .bind(nowMs, reason, row.id)
    .run();
  return { identity, version, revoked: true, reason: row.reason ?? reason };
}
