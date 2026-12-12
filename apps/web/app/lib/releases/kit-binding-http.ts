/**
 * `GET /api/v1/agentkit/kit-releases/:kit/:digest/bindings`: the signed kit
 * bindings (`skillx.kit-binding/v1`) of every SkillX release that ships in
 * the agentkit.best kit release `:kit` + `:digest`, so a gateway holding an
 * entitlement lease for that pair finds the `@agentkit/*` releases to read.
 *
 * 404 unless `SKILLX_RELEASES_API` is on and leases are enabled. The request
 * must carry `Authorization: AgentKit-Lease <jws>` naming exactly that pair
 * (else 403 `entitlement_required`). Each `binding` is the canonical JSON
 * string of the signed document, to verify byte for byte against the
 * release manifest. Answers are `private, no-store`.
 */
import { RELEASE_DIGEST_PATTERN, AGENTKIT_KIT_ID_PATTERN } from "@skillx/contracts";
import { entitlementRequired, leaseFromHeader, leasesEnabled, verifyEntitlementLease } from "~/lib/agentkit/entitlement-lease";
import type { LeaseEnv } from "~/lib/agentkit/entitlement-lease";
import { listBindings } from "./kit-binding-store";
import { ReleaseHttpError, errorResponse, notFoundResponse, releaseError } from "./release-http";
import { releasesApiEnabled } from "./release-limits";
import { checkReleaseRateLimit } from "./release-rate-limit";

const NO_STORE = { "Cache-Control": "private, no-store" };

export async function serveKitBindings(request: Request, env: Env & LeaseEnv, params: Record<string, string | undefined>, fetcher: typeof fetch = fetch): Promise<Response> {
  if (!releasesApiEnabled(env) || !leasesEnabled(env)) return notFoundResponse();
  try {
    const kit = params.kit ?? "";
    const digest = params.digest ?? "";
    if (!AGENTKIT_KIT_ID_PATTERN.test(kit)) throw releaseError(400, "invalid_kit", "kit must be an AgentKit kit ID such as engineer");
    if (!RELEASE_DIGEST_PATTERN.test(digest)) throw releaseError(400, "invalid_digest", "kit release digest must be sha256:<64 lowercase hex>");
    const token = leaseFromHeader(request.headers.get("Authorization"));
    if (token === null) throw entitlementRequired("send Authorization: AgentKit-Lease <lease> with a lease from agentkit.best that names this kit release");
    const lease = await verifyEntitlementLease(env, token, fetcher);
    if (!lease.packages.some((p) => p.id === kit && p.digest === digest)) {
      throw entitlementRequired(`the AgentKit lease does not name ${kit} ${digest}; request a lease for this kit release`);
    }
    const decision = await checkReleaseRateLimit(env.RELEASE_READ_LIMITER, `lease:${lease.subject}`.slice(0, 128));
    if (!decision.allowed) {
      return errorResponse(releaseError(429, "rate_limited", `too many requests; retry after ${decision.retryAfterSeconds} seconds`), {
        "Retry-After": String(decision.retryAfterSeconds),
      });
    }
    const bindings = await listBindings(env.DB, kit, digest);
    return Response.json({ kit, kitReleaseDigest: digest, bindings }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof ReleaseHttpError) return errorResponse(error);
    console.error("kit bindings read failed:", error instanceof Error ? error.message : String(error));
    return errorResponse(releaseError(500, "release.internal_error", "kit bindings read failed"));
  }
}
