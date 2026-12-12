/**
 * The entitlement lease of a release read, if the request carries one
 * (`Authorization: AgentKit-Lease <jws>`, see lib/agentkit/entitlement-lease.ts).
 * Null without that header, and while leases are off (the header then falls
 * through to `resolveRequestCredential`, which refuses an unknown scheme with
 * 401 `invalid_api_key`, as before). A present but refused lease throws 403
 * `entitlement_required`, never a fall back to anonymous.
 *
 * A verified lease holder is rate limited by its subject. A refused lease is
 * counted against the client IP (`lease-fail:ip:<ip>`), and an IP over that
 * budget gets 429 instead of 403, while a gateway that serves many users
 * from one egress IP is never limited by IP for valid leases. JWKS fetches are
 * throttled in issuer-jws.ts (an unknown `kid` refetches at most every 30 s; a
 * failed fetch with nothing cached is not retried for 5 s). A lease request is served as the lease alone: any cookie on
 * it is ignored, so it never reads as a SkillX account.
 */
import { leaseFromHeader, leasesEnabled, verifyEntitlementLease } from "~/lib/agentkit/entitlement-lease";
import type { LeaseEnv, VerifiedLease } from "~/lib/agentkit/entitlement-lease";
import { ReleaseHttpError, errorResponse, releaseError } from "./release-http";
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

/** Verifies the request's lease token; a refused lease is charged to the client IP's failure budget. */
export async function verifyLeaseToken(
  request: Request,
  env: LeaseEnv & { RELEASE_READ_LIMITER?: ReleaseReadLimiter },
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<VerifiedLease> {
  try {
    return await verifyEntitlementLease(env, token, fetcher);
  } catch (error) {
    if (error instanceof ReleaseHttpError && error.status === 403) {
      await enforceReadLimit(env.RELEASE_READ_LIMITER, `lease-fail:${rateLimitCaller(request, null)}`.slice(0, 128));
    }
    throw error;
  }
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
