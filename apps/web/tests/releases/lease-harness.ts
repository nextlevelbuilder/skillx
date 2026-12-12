/**
 * Entitlement lease fixtures: a fake agentkit.best AS (real ES256 key, JWKS)
 * signing `agentkit-lease+jwt` leases for a synthetic gateway audience, and a
 * release harness with synthetic `@agentkit/*` kit releases. No real kit
 * content, key or audience is used.
 */
import { vi } from "vitest";
import { resetJwksCache } from "~/lib/agentkit/access-token";
import { createFakeAs, ISS } from "../auth/agentkit-fake-as";
import { FakeRateLimiter } from "./fake-rate-limiter";
import { createHarness, file, tarOf } from "./release-harness";

export const GATEWAY = "https://gateway.test/mcp";
export const KD1 = `sha256:${"1".repeat(64)}`;
export const KD2 = `sha256:${"2".repeat(64)}`;
const REPO = "https://github.com/bestagentkits/agentkit";
const KIT = { provider: "kit", origin: "remote-signed" } as const;

export const LEASE_ENV = { SKILLX_AGENTKIT_LEASES: "1", SKILLX_LEASE_AUDIENCES: `https://other.test/mcp, ${GATEWAY}`, AGENTKIT_ISSUER: ISS };

export async function useLeaseHarness() {
  resetJwksCache();
  const h = await createHarness();
  const as = await createFakeAs();
  vi.stubGlobal("fetch", as.fetcher);
  const agentkitKey = await h.createKey("user-a", ["releases:publish:@agentkit"]);

  const publishKit = (slug: string, options: { kit?: string; version?: string; visibility?: string; digests?: unknown; path?: string } = {}) => {
    const kit = options.kit ?? "engineer";
    const metadata: Record<string, unknown> = {
      version: options.version ?? "0.2.0",
      provenance: KIT,
      visibility: options.visibility ?? "private",
      sourceProvenance: { repo: REPO, commit: "c".repeat(40), path: options.path ?? `kits/${kit}/skills/ak-${slug}` },
    };
    if (options.digests !== undefined) metadata.kitReleaseDigests = options.digests;
    const files = [file("SKILL.md", `---\nname: ${slug}\ndescription: synthetic ${slug}\n---\n# ${slug} ${metadata.version}\n`), file("notes.md", `synthetic ${slug}\n`)];
    return h.upload(`@agentkit/${slug}`, tarOf(files), { key: agentkitKey, metadata });
  };

  /** A lease for GATEWAY naming engineer@KD1 by default; `claims` and `header` override. */
  const lease = (claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return as.sign({ aud: GATEWAY, jti: "lease-1", iat: now, nbf: now, exp: now + 600, packages: [{ id: "engineer", digest: KD1 }], ...claims }, { typ: "agentkit-lease+jwt", ...header });
  };

  const limiter = new FakeRateLimiter(10_000);
  const env = (extra: Record<string, unknown> = LEASE_ENV) => ({ SKILLX_RELEASES_API: "1", DB: h.deps.db, R2: h.deps.bucket, RELEASE_READ_LIMITER: limiter, ...extra });
  return { h, as, lease, publishKit, env };
}

export const leaseHeaders = (token: string | null): Headers => {
  const headers = new Headers();
  if (token !== null) headers.set("Authorization", `AgentKit-Lease ${token}`);
  return headers;
};
