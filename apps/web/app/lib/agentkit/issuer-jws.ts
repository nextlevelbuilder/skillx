/**
 * Compact ES256 JWS signed by the agentkit.best AS, verified locally against
 * its JWKS (`<issuer>/.well-known/jwks.json`). Shared by access tokens
 * (`at+jwt`, access-token.ts) and entitlement leases (`agentkit-lease+jwt`,
 * entitlement-lease.ts); each caller checks its own `typ` and claims, so
 * neither verifier ever accepts the other's token.
 */

export class InvalidJwsError extends Error {}

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const JWKS_TTL_MS = 10 * 60_000;
/** An unknown `kid` refetches the JWKS at most this often (key rotation without a fetch storm). */
const JWKS_REFETCH_MS = 30_000;
const JWKS_TIMEOUT_MS = 5_000;
/** With nothing cached, a failed JWKS fetch is not retried for this long; requests meanwhile fail fast. */
const JWKS_FAILURE_BACKOFF_MS = 5_000;

export const looksLikeJwt = (token: string) => JWT_SHAPE.test(token);

export function base64UrlEncode(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

function decodeJson(part: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(base64UrlDecode(part)));
    if (value !== null && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new InvalidJwsError("malformed token");
}

interface JwksCache {
  issuer: string;
  keys: Map<string, CryptoKey>;
  fetchedAt: number;
  /** Last fetch attempt, successful or not; throttles refetches. */
  attemptedAt: number;
}
let cache: JwksCache | null = null;
/** One JWKS fetch at a time per isolate. */
let inflight: Promise<JwksCache> | null = null;
/** The last failed fetch while nothing was cached, so an outage is not hammered. */
let lastFailure: { issuer: string; at: number } | null = null;

/** Test hook: forget the cached JWKS. */
export function resetJwksCache(): void {
  cache = null;
  inflight = null;
  lastFailure = null;
}

async function loadJwks(issuer: string, fetcher: typeof fetch): Promise<JwksCache> {
  const res = await fetcher(`${issuer}/.well-known/jwks.json`, { signal: AbortSignal.timeout(JWKS_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`JWKS fetch failed with HTTP ${res.status}`);
  const body = (await res.json()) as { keys?: unknown };
  const keys = new Map<string, CryptoKey>();
  for (const jwk of Array.isArray(body.keys) ? body.keys : []) {
    const k = jwk as JsonWebKey & { kid?: unknown; use?: unknown };
    if (k.kty !== "EC" || k.crv !== "P-256" || typeof k.kid !== "string") continue;
    if ((k.alg !== undefined && k.alg !== "ES256") || (k.use !== undefined && k.use !== "sig")) continue;
    const { kty, crv, x, y } = k;
    keys.set(k.kid, await crypto.subtle.importKey("jwk", { kty, crv, x, y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]));
  }
  const now = Date.now();
  return { issuer, keys, fetchedAt: now, attemptedAt: now };
}

/**
 * Keys of `issuer`, refetched when the cache is older than the TTL or lacks
 * `kid`, at most every `JWKS_REFETCH_MS`. A failed refetch keeps serving the
 * cached keys; it throws only when there is nothing cached for the issuer,
 * and then fails fast for `JWKS_FAILURE_BACKOFF_MS` before fetching again.
 */
async function keyFor(issuer: string, kid: string, fetcher: typeof fetch): Promise<CryptoKey | undefined> {
  const now = Date.now();
  const current = cache !== null && cache.issuer === issuer ? cache : null;
  const wanted = current === null || now - current.fetchedAt > JWKS_TTL_MS || !current.keys.has(kid);
  if (current === null && lastFailure !== null && lastFailure.issuer === issuer && now - lastFailure.at < JWKS_FAILURE_BACKOFF_MS) {
    throw new Error("JWKS unavailable (backing off after a failed fetch)");
  }
  if (wanted && (current === null || now - current.attemptedAt > JWKS_REFETCH_MS)) {
    inflight ??= loadJwks(issuer, fetcher).finally(() => {
      inflight = null;
    });
    try {
      cache = await inflight;
      lastFailure = null;
    } catch (error) {
      if (current === null) {
        lastFailure = { issuer, at: Date.now() };
        throw error;
      }
      current.attemptedAt = now;
    }
  }
  return cache !== null && cache.issuer === issuer ? cache.keys.get(kid) : undefined;
}

/**
 * Verifies the shape, `alg: ES256`, a `typ` that `acceptTyp` approves (given
 * lowercased), a string `kid` of the issuer's JWKS and the signature, then
 * returns the claims. Claims are not checked here. Throws `InvalidJwsError`
 * for a token the caller must refuse; any other error means the JWKS could
 * not be read.
 */
export async function verifyIssuerJws(
  issuer: string,
  token: string,
  acceptTyp: (typ: string) => boolean,
  fetcher: typeof fetch,
): Promise<Record<string, unknown>> {
  if (!looksLikeJwt(token)) throw new InvalidJwsError("not a JWT");
  const [headerPart, payloadPart, signaturePart] = token.split(".");
  const header = decodeJson(headerPart);
  const typ = typeof header.typ === "string" ? header.typ.toLowerCase() : "";
  if (header.alg !== "ES256" || !acceptTyp(typ) || typeof header.kid !== "string") throw new InvalidJwsError("unsupported token type");
  // RFC 7515 4.1.11: no critical extension is understood here, so any `crit` is refused.
  if (header.crit !== undefined) throw new InvalidJwsError("unsupported critical header");
  const key = await keyFor(issuer, header.kid, fetcher);
  if (key === undefined) throw new InvalidJwsError("unknown signing key");
  const signed = new TextEncoder().encode(`${headerPart}.${payloadPart}`);
  let signature: Uint8Array<ArrayBuffer>;
  try {
    signature = base64UrlDecode(signaturePart);
  } catch {
    throw new InvalidJwsError("malformed signature");
  }
  if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, signed))) throw new InvalidJwsError("bad signature");
  return decodeJson(payloadPart);
}
