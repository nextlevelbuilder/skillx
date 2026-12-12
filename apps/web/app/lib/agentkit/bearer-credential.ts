/**
 * An agentkit.best access token as a SkillX API credential (identity
 * contract §4.2). The token's `sub` must have a live link to a SkillX account;
 * the request then runs as that account with SkillX scopes translated from
 * the AS scopes, so every route keeps its scoped-key rules:
 *
 * - `skillx-kits:read`  → `library:read`
 * - `skillx-kits:write` → `kits:write:@<handle>` for each active publisher the account owns,
 *   and for each such personal handle (never the `@agentkit` kit-content publisher)
 *   `releases:publish:@<handle>` (publish and promote, like a scoped publish key) and the
 *   token-only `owner:manage:@<handle>` (owner actions, see lib/releases/release-state-http.ts)
 */
import { LIBRARY_READ_SCOPE, kitsWriteScope, ownerManageScope, releasePublishScope } from "~/lib/auth/api-key-scopes";
import { releaseError } from "~/lib/releases/release-http";
import { InvalidAccessTokenError, verifyAccessToken } from "./access-token";
import { SKILLX_KITS_READ, SKILLX_KITS_WRITE, agentKitIdentityEnabled, agentKitIssuer, linkSettingsUrl } from "./agentkit-config";
import { ensureLinkLive, LinkUnavailableError } from "./link-liveness";
import type { LinkEnv } from "./link-liveness";
import { linkOfSubject } from "./link-store";

export interface AgentKitCredential {
  userId: string;
  scopes: string[];
}

/** Resolves a bearer access token to its linked account, or throws the bearer's 401/403/503. */
export type AgentKitResolver = (token: string) => Promise<AgentKitCredential>;

/** The publisher reserved for AgentKit kit content; a token never publishes or manages under it. */
export const AGENTKIT_PUBLISHER_HANDLE = "agentkit";

async function ownedPublishers(db: D1Database, userId: string): Promise<Array<{ handle: string; state: string }>> {
  const { results } = await db
    .prepare("SELECT handle, state FROM publishers WHERE owner_user_id = ? ORDER BY handle")
    .bind(userId)
    .all<{ handle: string; state: string }>();
  return results;
}

export async function skillxScopesFor(db: D1Database, userId: string, granted: readonly string[]): Promise<string[]> {
  const scopes: string[] = [];
  if (granted.includes(SKILLX_KITS_READ)) scopes.push(LIBRARY_READ_SCOPE);
  if (granted.includes(SKILLX_KITS_WRITE)) {
    const publishers = await ownedPublishers(db, userId);
    scopes.push(...publishers.filter((p) => p.state === "active").map((p) => kitsWriteScope(p.handle)));
    // Publish and manage scopes follow ownership, not state: the routes' own publisher-state
    // checks then refuse a suspended or revoked handle with their documented codes
    // (`publisher.inactive`, `publisher_revoked`) instead of a misleading `auth.scope_missing`.
    for (const { handle } of publishers.filter((p) => p.handle !== AGENTKIT_PUBLISHER_HANDLE)) {
      scopes.push(releasePublishScope(handle), ownerManageScope(handle));
    }
  }
  return scopes;
}

const unavailable = () => releaseError(503, "agentkit_unavailable", "agentkit.best could not be reached to verify the token; retry shortly");

export async function resolveAgentKitBearer(env: LinkEnv, token: string, fetcher: typeof fetch = fetch): Promise<AgentKitCredential> {
  let claims;
  try {
    claims = await verifyAccessToken(env, token, fetcher);
  } catch (error) {
    if (error instanceof InvalidAccessTokenError) throw releaseError(401, "invalid_token", "the AgentKit access token is not valid for SkillX");
    console.warn("agentkit bearer: JWKS unavailable:", error instanceof Error ? error.message : String(error));
    throw unavailable();
  }
  const notLinked = () =>
    releaseError(403, "account_not_linked", `this AgentKit account is not linked to a SkillX account; link it at ${linkSettingsUrl(env)}`);
  const link = await linkOfSubject(env.DB, agentKitIssuer(env), claims.sub);
  if (link === null) throw notLinked();
  try {
    if ((await ensureLinkLive(env, link, fetcher)) === "revoked") throw notLinked();
  } catch (error) {
    if (error instanceof LinkUnavailableError) throw unavailable();
    throw error;
  }
  return { userId: link.userId, scopes: await skillxScopesFor(env.DB, link.userId, claims.scopes) };
}

/** The resolver of linked AgentKit bearer tokens, or null while `SKILLX_AGENTKIT_IDENTITY` is off. */
export function agentKitResolver(env: LinkEnv): AgentKitResolver | null {
  return agentKitIdentityEnabled(env) ? (token) => resolveAgentKitBearer(env, token) : null;
}
