/**
 * Authorization of a release upload: a scoped publisher API key
 * (`releases:publish:@<handle>`) whose owner owns the active publisher of the
 * package handle, or a short-lived OIDC publish token (`sxo_...`, minted by
 * the trusted publishing exchange) for exactly that handle, or (while
 * `SKILLX_AGENTKIT_IDENTITY` is on) a linked agentkit.best access token whose
 * translated scopes hold `releases:publish:@<handle>`; its `apiKeyId` is
 * `agentkit:<userId>`. Sessions and legacy unscoped keys are not accepted.
 */
import { looksLikeJwt } from "~/lib/agentkit/access-token";
import type { AgentKitResolver } from "~/lib/agentkit/bearer-credential";
import { hashApiKey, hashScopedApiKey } from "~/lib/auth/api-key-utils";
import type { CredentialKind } from "~/lib/auth/scoped-viewer";
import { parseStoredScopes, releasePublishScope } from "~/lib/auth/api-key-scopes";
import { releaseError } from "./release-http";
import { verifyOidcPublishToken } from "./trusted-publish-token";

export interface AuthorizedPublisher {
  publisherId: string;
  handle: string;
  userId: string;
  apiKeyId: string;
  /** How the publisher authenticated; absent for an OIDC publish token. */
  credential?: CredentialKind;
}

const API_KEY_PATTERN = /^sx_[0-9a-f]{64}$/;
const KEY_QUERY = "SELECT id, user_id, scopes FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL";

type KeyRow = { id: string; user_id: string; scopes: string | null };

function unauthorized() {
  return releaseError(401, "auth.invalid_key", "a valid, unrevoked API key is required (Authorization: Bearer sx_...)");
}

function scopeMissing(handle: string) {
  return releaseError(403, "auth.scope_missing", `this API key does not hold the ${releasePublishScope(handle)} scope`);
}

export interface PublisherAuthOptions {
  /** `SKILLX_TOKEN_SECRET`; without it OIDC publish tokens are refused. */
  tokenSecret?: string | null;
  now?: Date;
  /** Resolves linked AgentKit access tokens; null or absent while the identity flag is off. */
  agentKit?: AgentKitResolver | null;
}

/** The active publisher `handle` owned by `userId`, or 403. */
async function ownedActivePublisher(db: D1Database, handle: string, userId: string, holder: string): Promise<{ id: string }> {
  const publisher = await db
    .prepare("SELECT id, owner_user_id, state FROM publishers WHERE handle = ?")
    .bind(handle)
    .first<{ id: string; owner_user_id: string | null; state: string }>();
  if (publisher === null || publisher.owner_user_id !== userId) {
    throw releaseError(403, "publisher.not_owner", `the ${holder} owner does not own publisher @${handle}`);
  }
  if (publisher.state !== "active") {
    throw releaseError(403, "publisher.inactive", `publisher @${handle} is ${publisher.state}`);
  }
  return publisher;
}

export async function authorizeReleasePublisher(
  db: D1Database,
  request: Request,
  handle: string,
  options: PublisherAuthOptions = {},
): Promise<AuthorizedPublisher> {
  const header = request.headers.get("Authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (token.startsWith("sxo_")) {
    const authorized = await verifyOidcPublishToken(db, token, handle, options.tokenSecret ?? null, options.now ?? new Date());
    if (authorized === null) throw unauthorized();
    return authorized;
  }
  if (options.agentKit && looksLikeJwt(token)) {
    const { userId, scopes } = await options.agentKit(token);
    if (!scopes.includes(releasePublishScope(handle))) {
      throw releaseError(403, "auth.scope_missing", `this AgentKit access token does not hold the ${releasePublishScope(handle)} scope`);
    }
    const publisher = await ownedActivePublisher(db, handle, userId, "token");
    return { publisherId: publisher.id, handle, userId, apiKeyId: `agentkit:${userId}`, credential: "agentkit_token" };
  }
  if (!API_KEY_PATTERN.test(token)) throw unauthorized();

  const key = await db.prepare(KEY_QUERY).bind(await hashScopedApiKey(token)).first<KeyRow>();
  if (key === null) {
    // A valid unscoped key gets the clearer "scope missing" answer.
    const legacy = await db.prepare(KEY_QUERY).bind(await hashApiKey(token)).first<KeyRow>();
    throw legacy === null ? unauthorized() : scopeMissing(handle);
  }

  const scopes = parseStoredScopes(key.scopes);
  if (scopes === null || !scopes.includes(releasePublishScope(handle))) throw scopeMissing(handle);

  const publisher = await ownedActivePublisher(db, handle, key.user_id, "key");

  try {
    await db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").bind(Date.now(), key.id).run();
  } catch (error) {
    // Usage bookkeeping must not block a publish; the failure is still reported.
    console.warn("release publish: cannot record API key use:", error instanceof Error ? error.message : String(error));
  }
  return { publisherId: publisher.id, handle, userId: key.user_id, apiKeyId: key.id, credential: "api_key" };
}
