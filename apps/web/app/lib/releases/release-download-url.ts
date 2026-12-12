/**
 * Signed, short-lived artifact download URLs for viewers who may read a
 * release (private packages need an entitlement), so a download can be
 * handed to a tool that holds no credentials (a package manager, `curl`).
 *
 * - `POST /api/v1/releases/:digest/artifact/url[?version=&package=]` runs the
 *   normal read path (viewer, rate limit, access rules of `release-access`)
 *   and answers `{url, expiresAt, ...}`. The URL is valid for 5 minutes.
 * - `GET /api/v1/downloads/:token` streams the artifact. The token is an
 *   HMAC (`SKILLX_TOKEN_SECRET`, purpose `artifact-download`) over the
 *   release digest, identity, version, viewer, minting API key id (null for a
 *   session) and expiry; it is never an API key and grants nothing else.
 *   Redemption re-applies the access rules for the same viewer and requires
 *   the minting key to be unrevoked, so a revoked key or entitlement, a
 *   quarantine or a suspended publisher stops a URL that was already issued.
 *   Answers are `no-store`. A URL minted under an AgentKit entitlement lease
 *   carries the lease's packages instead of a viewer, expires no later than
 *   the lease, and is redeemed against those packages.
 *
 * The public artifact path (`/api/v1/releases/:digest/artifact`) is
 * unchanged. Without the secret, minting is `503 download_url.unavailable`
 * and every token is invalid (`404`).
 */
import { RELEASE_DIGEST_PATTERN, RELEASE_VERSION_PATTERN, PACKAGE_NAME_PATTERN } from "@skillx/contracts";
import { notFound, resolveReleaseByDigest } from "./release-access";
import { ReleaseHttpError, errorResponse, notFoundResponse, releaseError } from "./release-http";
import { releasesApiEnabled } from "./release-limits";
import { checkReleaseRateLimit, rateLimitCaller } from "./release-rate-limit";
import { artifactResponse, resolveDigestTarget, serveReleaseRead } from "./release-read";
import type { ReadContext } from "./release-read";
import { signToken, tokenSecret, verifyToken } from "./release-tokens";
import { entitlementRequired, leasesEnabled } from "~/lib/agentkit/entitlement-lease";
import type { LeasePackage } from "~/lib/agentkit/entitlement-lease";

export const DOWNLOAD_URL_TTL_MS = 5 * 60_000;
const NO_STORE = { "Cache-Control": "no-store" };

type Params = Record<string, string | undefined>;

/** `POST /api/v1/releases/:digest/artifact/url` */
export function serveDownloadUrlMint(request: Request, env: Env, params: Params, now: () => Date = () => new Date()): Promise<Response> {
  return serveReleaseRead(request, env, async (ctx: ReadContext) => {
    if (request.method !== "POST") {
      return Response.json({ error: { code: "method_not_allowed", message: "use POST" } }, { status: 405, headers: { Allow: "POST", ...NO_STORE } });
    }
    const release = await resolveDigestTarget(ctx, params);
    const secret = tokenSecret(env);
    if (secret === null) throw releaseError(503, "download_url.unavailable", "signed download URLs are not configured");
    // A URL minted under a lease carries its packages and never outlives it.
    const leaseEnd = ctx.lease ? ctx.lease.expiresAt * 1000 : Number.POSITIVE_INFINITY;
    // Within the verifier's clock skew a lease can be accepted after its end: never mint a dead URL.
    if (leaseEnd <= now().getTime()) throw entitlementRequired("the AgentKit lease has ended; request a new lease from agentkit.best and retry");
    const exp = Math.min(now().getTime() + DOWNLOAD_URL_TTL_MS, leaseEnd);
    const token = await signToken(secret, "artifact-download", {
      v: 1,
      d: release.releaseDigest,
      i: release.identity,
      n: release.version,
      u: ctx.userId,
      k: ctx.keyId ?? null,
      ...(ctx.lease ? { l: ctx.lease.packages } : {}),
      exp,
    });
    const origin = new URL(request.url).origin;
    return Response.json(
      {
        url: `${origin}/api/v1/downloads/${token}`,
        expiresAt: new Date(exp).toISOString(),
        identity: release.identity,
        version: release.version,
        releaseDigest: release.releaseDigest,
        artifactDigest: release.artifactDigest,
        artifactSize: release.artifactSize,
      },
      { headers: NO_STORE },
    );
  });
}

/** The lease packages a token carries; it was signed by this server, so only the shape is checked. */
function leasePackagesOf(value: unknown): LeasePackage[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const ok = value.every((p: unknown) => typeof (p as LeasePackage)?.id === "string" && typeof (p as LeasePackage)?.digest === "string");
  return ok ? (value as LeasePackage[]) : null;
}

function parsePayload(payload: Record<string, unknown> | null) {
  if (payload === null || payload.v !== 1) return null;
  const { d, i, n, u, k, l } = payload;
  if (typeof d !== "string" || !RELEASE_DIGEST_PATTERN.test(d)) return null;
  if (typeof i !== "string" || !PACKAGE_NAME_PATTERN.test(i)) return null;
  if (typeof n !== "string" || !RELEASE_VERSION_PATTERN.test(n)) return null;
  if (u !== null && typeof u !== "string") return null;
  // `k` is absent only from URLs minted before it existed (they expire within the TTL).
  if (k !== undefined && k !== null && (typeof k !== "string" || k === "" || u === null)) return null;
  const lease = l === undefined ? null : leasePackagesOf(l);
  if (l !== undefined && (lease === null || u !== null)) return null;
  return { digest: d, identity: i, version: n, userId: u as string | null, keyId: (k ?? null) as string | null, lease };
}

/** The minting key is still unrevoked and still belongs to the viewer. */
async function keyStillValid(db: D1Database, keyId: string, userId: string): Promise<boolean> {
  const row = await db.prepare("SELECT 1 AS ok FROM api_keys WHERE id = ? AND user_id = ? AND revoked_at IS NULL").bind(keyId, userId).first();
  return row !== null;
}

/** `GET /api/v1/downloads/:token` */
export async function serveDownloadRedeem(request: Request, env: Env, params: Params, now: () => Date = () => new Date()): Promise<Response> {
  if (!releasesApiEnabled(env)) return notFoundResponse();
  try {
    const decision = await checkReleaseRateLimit(env.RELEASE_READ_LIMITER, rateLimitCaller(request, null));
    if (!decision.allowed) {
      return errorResponse(releaseError(429, "rate_limited", `too many requests; retry after ${decision.retryAfterSeconds} seconds`), {
        "Retry-After": String(decision.retryAfterSeconds),
      });
    }
    const secret = tokenSecret(env);
    const target = secret === null ? null : parsePayload(await verifyToken(secret, "artifact-download", params.token ?? "", now()));
    // Forged, expired and unconfigured all answer like an unknown release.
    if (target === null) throw notFound();
    // A URL minted with an API key dies with the key: revocation answers like an unknown release.
    if (target.keyId !== null && !(await keyStillValid(env.DB, target.keyId, target.userId!))) throw notFound();
    // A URL minted under a lease dies when leases are switched off (the kill switch).
    if (target.lease !== null && !leasesEnabled(env)) throw notFound();
    const release = await resolveReleaseByDigest(env.DB, target.digest, target.userId, target.version, target.identity, target.lease);
    return await artifactResponse({ db: env.DB, bucket: env.R2, userId: target.userId, request }, release, "no-store");
  } catch (error) {
    if (error instanceof ReleaseHttpError) return errorResponse(error);
    console.error("release download failed:", error instanceof Error ? error.message : String(error));
    return errorResponse(releaseError(500, "release.internal_error", "release download failed"));
  }
}
