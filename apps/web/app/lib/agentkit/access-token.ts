/**
 * Local verification of agentkit.best access tokens (RFC 9068 `at+jwt`,
 * ES256) against the AS JWKS. No introspection: the AS issues 60-second
 * tokens for SkillX, so a revoked grant stops working within a minute.
 */
import { agentKitIssuer, skillxResource } from "./agentkit-config";
import type { AgentKitEnv } from "./agentkit-config";
import { InvalidJwsError, verifyIssuerJws } from "./issuer-jws";

export { base64UrlDecode, base64UrlEncode, looksLikeJwt, resetJwksCache } from "./issuer-jws";

export interface AccessTokenClaims {
  sub: string;
  scopes: string[];
  clientId: string | null;
  grantId: string | null;
  exp: number;
  /** Paid AgentKit kits from the `agentkit_kits` claim, sorted and unique; `[]` when absent or invalid. */
  kits: string[];
}

export class InvalidAccessTokenError extends Error {}

/** Clock skew tolerated on `exp` and `iat`, in seconds. */
const SKEW_SECONDS = 5;

/** An AgentKit kit name, as in `kits/<kit>/kit.yaml`. */
export const KIT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_KITS = 32;

/** Fails closed: anything but an array of kit names grants no kit, and an invalid entry is dropped. */
export function parseKitsClaim(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const kits = value.filter((kit): kit is string => typeof kit === "string" && KIT_NAME_PATTERN.test(kit));
  return [...new Set(kits)].sort().slice(0, MAX_KITS);
}

/**
 * Verifies signature, `typ`, `iss`, exact `aud` (the SkillX resource), `exp`
 * and `iat`. Throws `InvalidAccessTokenError` for a token SkillX must refuse;
 * any other error means the JWKS could not be read.
 */
export async function verifyAccessToken(env: AgentKitEnv, token: string, fetcher: typeof fetch = fetch, nowSeconds = Math.floor(Date.now() / 1000)): Promise<AccessTokenClaims> {
  const issuer = agentKitIssuer(env);
  let claims: Record<string, unknown>;
  try {
    claims = await verifyIssuerJws(issuer, token, (typ) => typ === "at+jwt" || typ === "application/at+jwt", fetcher);
  } catch (error) {
    if (error instanceof InvalidJwsError) throw new InvalidAccessTokenError(error.message);
    throw error;
  }
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== issuer || !audiences.includes(skillxResource(env))) throw new InvalidAccessTokenError("wrong issuer or audience");
  if (typeof claims.exp !== "number" || claims.exp + SKEW_SECONDS <= nowSeconds) throw new InvalidAccessTokenError("expired");
  if (typeof claims.iat === "number" && claims.iat - SKEW_SECONDS > nowSeconds) throw new InvalidAccessTokenError("issued in the future");
  if (typeof claims.sub !== "string" || claims.sub === "") throw new InvalidAccessTokenError("no subject");
  const scope = typeof claims.scope === "string" ? claims.scope : "";
  return {
    sub: claims.sub,
    scopes: scope.split(" ").filter(Boolean),
    clientId: typeof claims.client_id === "string" ? claims.client_id : null,
    grantId: typeof claims.grant_id === "string" ? claims.grant_id : null,
    exp: claims.exp,
    kits: parseKitsClaim(claims.agentkit_kits),
  };
}
