/**
 * The entitlement lease of a release read, if the request carries one
 * (`Authorization: AgentKit-Lease <jws>`, see lib/agentkit/entitlement-lease.ts).
 * Null without that header, and while leases are off (the header then falls
 * through to `resolveRequestCredential`, which refuses an unknown scheme with
 * 401 `invalid_api_key`, as before). A present but refused lease throws 403
 * `entitlement_required`, never a fall back to anonymous.
 *
 * Verifying a lease may fetch the agentkit.best JWKS, so the client IP is
 * rate limited before any verification; the verified lease holder is limited
 * again by its subject. A lease request is served as the lease alone: any
 * cookie on it is ignored, so it never reads as a SkillX account.
 */
import { leaseFromHeader, leasesEnabled, verifyEntitlementLease } from "~/lib/agentkit/entitlement-lease";
import type { LeaseEnv, VerifiedLease } from "~/lib/agentkit/entitlement-lease";
import { errorResponse, releaseError } from "./release-http";
import { checkReleaseRateLimit, rateLimitCaller } from "./release-rate-limit";
import type { ReleaseReadLimiter } from "./release-rate-limit";

/** A refusal by the read rate limiter; answer it with `rateLimited`. */
export class LeaseRateLimited extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("rate limited");
  }
}

/** The 429 answer to a `LeaseRateLimited`. */
export function rateLimited(error: LeaseRateLimited): Response {
  return errorResponse(releaseError(429, "rate_limited", `too many requests; retry after ${error.retryAfterSeconds} seconds`), {
    "Retry-After": String(error.retryAfterSeconds),
  });
}

/** Counts one request of `caller`; throws `LeaseRateLimited` when over the limit. */
export async function enforceReadLimit(limiter: ReleaseReadLimiter | undefined, caller: string): Promise<void> {
  const decision = await checkReleaseRateLimit(limiter, caller);
  if (!decision.allowed) throw new LeaseRateLimited(decision.retryAfterSeconds);
}

/** Verifies the request's lease token after an IP rate limit check. */
export async function verifyLeaseToken(
  request: Request,
  env: LeaseEnv & { RELEASE_READ_LIMITER?: ReleaseReadLimiter },
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<VerifiedLease> {
  await enforceReadLimit(env.RELEASE_READ_LIMITER, rateLimitCaller(request, null));
  return verifyEntitlementLease(env, token, fetcher);
}

export async function resolveLeaseViewer(
  request: Request,
  env: LeaseEnv & { RELEASE_READ_LIMITER?: ReleaseReadLimiter },
  fetcher: typeof fetch = fetch,
): Promise<VerifiedLease | null> {
  const token = leaseFromHeader(request.headers.get("Authorization"));
  if (token === null || !leasesEnabled(env)) return null;
  return verifyLeaseToken(request, env, token, fetcher);
}
