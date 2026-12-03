/**
 * Admin HTTP endpoints of the trust registry: the semantic assessment queue
 * and result ingestion (`semantic-ingest.ts`). Admin only (`X-Admin-Secret`,
 * counted on `RELEASE_WRITE_LIMITER`); accounts get 403. 404 unless both
 * `SKILLX_RELEASES_API` and `SKILLX_TRUST_ATTESTATIONS` are on.
 */
import { ReleaseHttpError, errorResponse, notFoundResponse, releaseError } from "~/lib/releases/release-http";
import { releasesApiEnabled } from "~/lib/releases/release-limits";
import { NO_STORE, failureHeaders, invalidRequest, methodNotAllowed, readJsonObject, resolveLimitedActor } from "~/lib/releases/release-state-http";
import { attestationSettings } from "./attestation-issue";
import { ASSESSMENT_FIELDS, MAX_PENDING, listPending, parseSemanticResult, recordSemanticResult } from "./semantic-ingest";
import { parseRevocationReason, revokeRelease, trustMetrics } from "./trust-review";

const REVOKE_FIELDS: ReadonlySet<string> = new Set(["reason"]);

export type TrustEnv = Env & Partial<Record<"SKILLX_TRUST_ATTESTATIONS" | "SKILLX_TRUST_RUBRIC_VERSION" | "SKILLX_TRUST_MIN_COMPOSITE_BP" | "SKILLX_TRUST_MIN_RATINGS" | "SKILLX_TRUST_MIN_INSTALLS" | "SKILLX_TRUST_MIN_PRIOR_RELEASES", string>>;

/** Worker var `SKILLX_TRUST_ATTESTATIONS`: "1" or "true" turns the trust registry on (default off). */
export function trustAttestationsEnabled(env: { SKILLX_TRUST_ATTESTATIONS?: string }): boolean {
  const value = (env.SKILLX_TRUST_ATTESTATIONS ?? "").trim().toLowerCase();
  return value === "1" || value === "true";
}

export async function serveTrustAdmin(request: Request, env: TrustEnv, run: () => Promise<Response>): Promise<Response> {
  if (!releasesApiEnabled(env) || !trustAttestationsEnabled(env)) return notFoundResponse();
  try {
    const actor = await resolveLimitedActor(request, env);
    if (actor.kind !== "admin") throw releaseError(403, "trust.admin_only", "only an admin may use the trust registry admin API");
    return await run();
  } catch (error) {
    if (error instanceof ReleaseHttpError) return errorResponse(error, failureHeaders(error));
    console.error("trust admin request failed:", error instanceof Error ? error.message : String(error));
    return errorResponse(releaseError(500, "trust.internal_error", "trust admin request failed"));
  }
}

/** `GET /api/v1/admin/assessments/pending?limit=` */
export function servePending(request: Request, env: TrustEnv): Promise<Response> {
  return serveTrustAdmin(request, env, async () => {
    const raw = new URL(request.url).searchParams.get("limit");
    const limit = raw === null ? 20 : Number(raw);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PENDING) throw invalidRequest(`limit must be an integer 1..${MAX_PENDING}`);
    const { rubricVersion } = attestationSettings(env);
    return Response.json({ rubricVersion, releases: await listPending(env.DB, rubricVersion, limit) }, { headers: NO_STORE });
  });
}

/** `GET /api/v1/admin/trust-metrics` */
export function serveTrustMetrics(request: Request, env: TrustEnv, now: () => Date = () => new Date()): Promise<Response> {
  return serveTrustAdmin(request, env, async () =>
    Response.json(await trustMetrics(env.DB, attestationSettings(env).rubricVersion, now().getTime()), { headers: NO_STORE }),
  );
}

/** `POST /api/v1/packages/:scope/:slug/releases/:version/attestation/revoke` */
export function serveRevokeAttestation(request: Request, env: TrustEnv, params: Record<string, string | undefined>, now: () => Date = () => new Date()): Promise<Response> {
  return serveTrustAdmin(request, env, async () => {
    if (request.method !== "POST") return methodNotAllowed();
    const body = await readJsonObject(request, REVOKE_FIELDS, 4 * 1024);
    return Response.json(await revokeRelease(env.DB, params, parseRevocationReason(body.reason), now().getTime()), { headers: NO_STORE });
  });
}

/** `POST /api/v1/admin/assessments` */
export function serveRecordAssessment(request: Request, env: TrustEnv, now: () => Date = () => new Date()): Promise<Response> {
  return serveTrustAdmin(request, env, async () => {
    if (request.method !== "POST") return methodNotAllowed();
    const parsed = parseSemanticResult(await readJsonObject(request, ASSESSMENT_FIELDS, 64 * 1024));
    const { rubricVersion } = attestationSettings(env);
    if (!(await recordSemanticResult(env.DB, rubricVersion, parsed, now().getTime()))) throw releaseError(404, "not_found", "no public release has this tree");
    return Response.json({ releaseDigest: parsed.releaseDigest, rubricVersion, outcome: parsed.result.engine.outcome }, { headers: NO_STORE });
  });
}
