/**
 * AgentKit entitlement leases as a read credential for paid kit releases.
 *
 * agentkit.best signs a lease (compact ES256 JWS, `typ: agentkit-lease+jwt`,
 * the AS JWKS) for one account and one gateway (`aud`, the gateway's MCP
 * resource), naming 1 to 16 packages `{id: <kit>, digest: sha256:<hex>}` of
 * agentkit.best kit releases, for at most 24 hours. A gateway sends it as
 *
 *     Authorization: AgentKit-Lease <jws>
 *
 * and reads exactly the `@agentkit/*` kit releases whose signed kit binding
 * (`skillx.kit-binding/v1`) lists one of those `{kit, digest}` pairs. The
 * lease never acts as a SkillX account, and SkillX needs no link for it.
 *
 * Off unless `SKILLX_AGENTKIT_LEASES` is "1"/"true" AND
 * `SKILLX_LEASE_AUDIENCES` names at least one gateway resource; off, the
 * header is an unknown `Authorization` scheme (401 `invalid_api_key`), as
 * before. Revocation is the gateway's job (it polls the agentkit.best
 * revocation list, which only it may read). SkillX cannot see that list, so it
 * bounds what a revoked lease can still read: a lease is accepted only for
 * LEASE_MAX_AGE_SECONDS after its `iat` (and never past `exp`), so a gateway
 * re-requests a lease at least every 15 minutes and a revocation takes effect
 * at SkillX within that window.
 */
import { releaseError } from "~/lib/releases/release-http";
import type { ReleaseHttpError } from "~/lib/releases/release-http";
import { agentKitIssuer } from "./agentkit-config";
import { KIT_NAME_PATTERN } from "./access-token";
import { InvalidJwsError, verifyIssuerJws } from "./issuer-jws";

export interface LeaseEnv {
  SKILLX_AGENTKIT_LEASES?: string;
  /** Comma-separated gateway resources a lease `aud` must equal exactly. */
  SKILLX_LEASE_AUDIENCES?: string;
  AGENTKIT_ISSUER?: string;
}

export interface LeasePackage {
  id: string;
  digest: string;
}

export interface VerifiedLease {
  /** The agentkit.best account (`sub`); never a SkillX user id. */
  subject: string;
  leaseId: string;
  audience: string;
  /** When SkillX stops honouring the lease: min(`exp`, `iat` + 15 min), in seconds since the epoch. */
  expiresAt: number;
  packages: LeasePackage[];
}

export const LEASE_SCHEME = "AgentKit-Lease";
export const LEASE_TYPE = "agentkit-lease+jwt";
/** Clock skew tolerated on `exp`, `nbf` and `iat`, in seconds. */
export const LEASE_SKEW_SECONDS = 30;
/** The issuer's hard ceiling on a lease lifetime; a longer one is refused. */
export const LEASE_MAX_LIFETIME_SECONDS = 24 * 60 * 60;
/** How long after `iat` SkillX still honours a lease, bounding revocation lag. */
export const LEASE_MAX_AGE_SECONDS = 15 * 60;
const MAX_LEASE_PACKAGES = 16;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export function leasesEnabled(env: LeaseEnv): boolean {
  const value = (env.SKILLX_AGENTKIT_LEASES ?? "").trim().toLowerCase();
  return (value === "1" || value === "true") && leaseAudiences(env).length > 0;
}

export function leaseAudiences(env: LeaseEnv): string[] {
  return (env.SKILLX_LEASE_AUDIENCES ?? "").split(",").map((a) => a.trim()).filter((a) => /^https:\/\/\S+$/.test(a));
}

/** The lease in `Authorization: AgentKit-Lease <jws>` (scheme case-insensitive), or null for any other header. */
export function leaseFromHeader(header: string | null): string | null {
  return header === null ? null : (/^agentkit-lease\s+(\S+)\s*$/i.exec(header)?.[1] ?? null);
}

/** 403 `entitlement_required`: what was wrong with the lease and what to do. */
export const entitlementRequired = (message: string): ReleaseHttpError => releaseError(403, "entitlement_required", message);

const refuse = (why: string) =>
  entitlementRequired(`the AgentKit lease is not accepted (${why}); request a new lease from agentkit.best for this release and retry`);

function parsePackages(value: unknown): LeasePackage[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_LEASE_PACKAGES) return null;
  const packages: LeasePackage[] = [];
  for (const entry of value as unknown[]) {
    const { id, digest } = (entry ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || !KIT_NAME_PATTERN.test(id) || typeof digest !== "string" || !DIGEST.test(digest)) return null;
    packages.push({ id, digest });
  }
  return packages;
}

/**
 * Verifies a lease: signature and `kid` against the AS JWKS, `alg` ES256,
 * `typ` `agentkit-lease+jwt`, `iss`, `aud` equal to a configured gateway
 * resource, `exp`/`nbf`/`iat` with a 30 s skew, a lifetime of at most 24 h,
 * an age of at most 15 min since `iat`, `sub`, `jti` and the package list. A refused lease throws 403
 * `entitlement_required`; an unreachable JWKS throws 503 `agentkit_unavailable`.
 */
export async function verifyEntitlementLease(env: LeaseEnv, token: string, fetcher: typeof fetch = fetch, now = Math.floor(Date.now() / 1000)): Promise<VerifiedLease> {
  const issuer = agentKitIssuer(env);
  let claims: Record<string, unknown>;
  try {
    claims = await verifyIssuerJws(issuer, token, (typ) => typ === LEASE_TYPE || typ === `application/${LEASE_TYPE}`, fetcher);
  } catch (error) {
    if (error instanceof InvalidJwsError) throw refuse("signature, type or algorithm is invalid");
    console.warn("agentkit lease: JWKS unavailable:", error instanceof Error ? error.message : String(error));
    throw releaseError(503, "agentkit_unavailable", "agentkit.best could not be reached to verify the lease; retry shortly");
  }
  const { iss, aud, sub, jti, exp, iat, nbf } = claims;
  if (iss !== issuer) throw refuse("wrong issuer");
  if (typeof aud !== "string" || !leaseAudiences(env).includes(aud)) throw refuse("it was issued for another audience");
  if (typeof exp !== "number" || exp + LEASE_SKEW_SECONDS <= now) throw refuse("expired");
  for (const start of [iat, nbf]) {
    if (start !== undefined && (typeof start !== "number" || start - LEASE_SKEW_SECONDS > now)) throw refuse("not yet valid");
  }
  if (typeof iat !== "number" || exp - iat > LEASE_MAX_LIFETIME_SECONDS) throw refuse("lifetime over 24 hours");
  if (iat + LEASE_MAX_AGE_SECONDS + LEASE_SKEW_SECONDS <= now) throw refuse("issued more than 15 minutes ago");
  if (typeof sub !== "string" || sub === "" || typeof jti !== "string" || jti === "") throw refuse("no subject or lease id");
  const packages = parsePackages(claims.packages);
  if (packages === null) throw refuse("malformed package list");
  return { subject: sub, leaseId: jti, audience: aud, expiresAt: Math.min(exp, iat + LEASE_MAX_AGE_SECONDS), packages };
}
