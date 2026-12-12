/**
 * A linked agentkit.best access token over the release state harness: a fake
 * AS whose `sub` is linked to `user-a`, and the env extras that turn
 * `SKILLX_AGENTKIT_IDENTITY` on. Call `useAgentKitToken` in `beforeEach`
 * after `useStateHarness` (or with any harness D1) and `vi.unstubAllGlobals`
 * in `afterEach`.
 */
import { vi } from "vitest";
import { resetJwksCache } from "~/lib/agentkit/access-token";
import { insertLink } from "~/lib/agentkit/link-store";
import { createFakeAs, ISS } from "./agentkit-fake-as";

export const IDENTITY_ENV = {
  SKILLX_AGENTKIT_IDENTITY: "1",
  AGENTKIT_ISSUER: ISS,
  ENVIRONMENT: "production",
  BETTER_AUTH_SECRET: "test-secret-at-least-32-characters-long",
};

export async function useAgentKitToken(db: D1Database, raw: { prepare(sql: string): { run(...params: unknown[]): unknown } }, userId = "user-a") {
  resetJwksCache();
  const as = await createFakeAs();
  vi.stubGlobal("fetch", as.fetcher);
  for (const id of ["user-a", "user-b"]) {
    raw.prepare('INSERT OR IGNORE INTO "user" (id, name, email, createdAt, updatedAt) VALUES (?, ?, ?, 1, 1)').run(id, id, `${id}@example.test`);
  }
  await insertLink(db, { userId, issuer: ISS, sub: "ak-user-1", scopes: as.state.scope, refreshTokenEnc: null, linkedAt: Date.now(), validatedAt: Date.now(), kits: [] });
  return { as, token: (scope?: string) => as.sign(scope === undefined ? {} : { scope }) };
}
