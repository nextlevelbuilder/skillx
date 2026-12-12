/**
 * The entitlement lease of a release read, if the request carries one
 * (`Authorization: AgentKit-Lease <jws>`, see lib/agentkit/entitlement-lease.ts).
 * Null without that header, and while leases are off (the header then falls
 * through to `resolveRequestCredential`, which refuses an unknown scheme with
 * 401 `invalid_api_key`, as before). A present but refused lease throws 403
 * `entitlement_required`, never a fall back to anonymous.
 */
import { leaseFromHeader, leasesEnabled, verifyEntitlementLease } from "~/lib/agentkit/entitlement-lease";
import type { LeaseEnv, VerifiedLease } from "~/lib/agentkit/entitlement-lease";

export async function resolveLeaseViewer(request: Request, env: LeaseEnv, fetcher: typeof fetch = fetch): Promise<VerifiedLease | null> {
  const token = leaseFromHeader(request.headers.get("Authorization"));
  if (token === null || !leasesEnabled(env)) return null;
  return verifyEntitlementLease(env, token, fetcher);
}
