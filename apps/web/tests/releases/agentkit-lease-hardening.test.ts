import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loader as manifestLoader } from "~/routes/api.v1.release-manifest";
import { action as mintAction } from "~/routes/api.v1.release-download-url";
import { serveDownloadRedeem } from "~/lib/releases/release-download-url";
import { resetJwksCache } from "~/lib/agentkit/access-token";
import { LEASE_MAX_AGE_SECONDS } from "~/lib/agentkit/entitlement-lease";
import { serveKitBindings } from "~/lib/releases/kit-binding-http";
import { FakeRateLimiter } from "./fake-rate-limiter";
import { KD1, LEASE_ENV, leaseHeaders, useLeaseHarness } from "./lease-harness";

/**
 * Lease edge cases: the 15-minute acceptance window after `iat`, future
 * `iat`/`nbf`, `crit` headers, an unreachable JWKS, the IP limit before any
 * verification, unbound versions of a bound package, and download URLs that
 * outlive the lease window or the flag. Synthetic kits, key and audience only.
 */

type LeaseHarness = Awaited<ReturnType<typeof useLeaseHarness>>;
let t: LeaseHarness;
let boundDigest: string;
const TOKEN_ENV = { ...LEASE_ENV, SKILLX_TOKEN_SECRET: "test-token-secret-0123456789abcdef" };

beforeEach(async () => {
  t = await useLeaseHarness();
  const bound = await t.publishKit("advise", { digests: [KD1] });
  expect(bound.status).toBe(200);
  boundDigest = bound.body.releaseDigest as string;
});

afterEach(() => vi.unstubAllGlobals());

const envOf = (extra?: Record<string, unknown>) => t.env(extra);
const ctx = (extra?: Record<string, unknown>) => ({ cloudflare: { env: envOf(extra) } });

function manifest(token: string | null, extra?: Record<string, unknown>, version = "0.2.0") {
  const request = new Request(`https://skillx.test/api/v1/packages/@agentkit/advise/releases/${version}`, { headers: leaseHeaders(token) });
  return manifestLoader({ request, params: { scope: "@agentkit", slug: "advise", version }, context: ctx(extra) } as never);
}

const codeOf = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;
const now = () => Math.floor(Date.now() / 1000);

describe("lease time window", () => {
  it("refuses a lease issued more than 15 minutes ago, even before exp", async () => {
    const iat = now() - LEASE_MAX_AGE_SECONDS - 31;
    const res = await manifest(await t.lease({ iat, nbf: iat, exp: now() + 3600 }));
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe("entitlement_required");
    expect((await manifest(await t.lease({ iat: now() - 60, nbf: now() - 60, exp: now() + 3600 }))).status).toBe(200);
  });

  it("refuses a future iat or nbf beyond the skew", async () => {
    expect((await manifest(await t.lease({ iat: now() + 120, nbf: now(), exp: now() + 600 }))).status).toBe(403);
    expect((await manifest(await t.lease({ iat: now(), nbf: now() + 120, exp: now() + 600 }))).status).toBe(403);
  });

  it("caps a download URL at iat + 15 min, and the URL dies at that time or when leases go off", async () => {
    const iat = now() - 800;
    const token = await t.lease({ iat, nbf: iat, exp: now() + 3600 });
    const request = new Request(`https://skillx.test/api/v1/releases/${boundDigest}/artifact/url`, { method: "POST", headers: leaseHeaders(token) });
    const minted = await mintAction({ request, params: { digest: boundDigest }, context: ctx(TOKEN_ENV) } as never);
    expect(minted.status).toBe(200);
    const { url, expiresAt } = (await minted.json()) as { url: string; expiresAt: string };
    expect(Date.parse(expiresAt)).toBe((iat + LEASE_MAX_AGE_SECONDS) * 1000);
    const redeem = (at: Date, extra: Record<string, unknown> = TOKEN_ENV) =>
      serveDownloadRedeem(new Request(url), envOf(extra) as never, { token: url.slice(url.lastIndexOf("/") + 1) }, () => at);
    expect((await redeem(new Date())).status).toBe(200);
    expect((await redeem(new Date((iat + LEASE_MAX_AGE_SECONDS + 1) * 1000))).status).toBe(404);
    expect((await redeem(new Date(), { ...TOKEN_ENV, SKILLX_AGENTKIT_LEASES: "0" })).status).toBe(404);
  });
});

describe("lease verification hardening", () => {
  it("refuses a JWS with a crit header", async () => {
    const res = await manifest(await t.lease({}, { crit: ["exp"] }));
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe("entitlement_required");
  });

  it("answers 503 agentkit_unavailable when the JWKS cannot be fetched", async () => {
    const token = await t.lease();
    resetJwksCache();
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    const res = await manifest(token);
    expect(res.status).toBe(503);
    expect(await codeOf(res)).toBe("agentkit_unavailable");
  });

  it("backs off after a failed JWKS fetch with nothing cached instead of refetching per request", async () => {
    const token = await t.lease();
    resetJwksCache();
    const failing = vi.fn(async () => new Response("down", { status: 502 }));
    vi.stubGlobal("fetch", failing);
    for (let i = 0; i < 5; i++) expect((await manifest(token)).status).toBe(503);
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it("never limits valid leases by IP, so one gateway IP serves many lease holders", async () => {
    const limiter = new FakeRateLimiter(1);
    const env = { ...LEASE_ENV, RELEASE_READ_LIMITER: limiter };
    const headers = { "CF-Connecting-IP": "203.0.113.7" };
    for (const sub of ["user-1", "user-2", "user-3"]) {
      const request = new Request("https://skillx.test/api/v1/packages/@agentkit/advise/releases/0.2.0", { headers: { ...headers, Authorization: `AgentKit-Lease ${await t.lease({ sub })}` } });
      const res = await manifestLoader({ request, params: { scope: "@agentkit", slug: "advise", version: "0.2.0" }, context: ctx(env) } as never);
      expect(res.status).toBe(200);
    }
    expect([...limiter.counts.keys()].some((key) => key.includes("ip:"))).toBe(false);
  });

  it("charges refused leases to the client IP, then answers 429 on read and bindings", async () => {
    const limiter = new FakeRateLimiter(1);
    const env = { ...LEASE_ENV, RELEASE_READ_LIMITER: limiter };
    const bad = await t.lease({ aud: "https://skillx.sh/api" });
    expect((await manifest(bad, env)).status).toBe(403);
    const read = await manifest(bad, env);
    expect(read.status).toBe(429);
    expect(read.headers.get("Retry-After")).toBe("60");
    const request = new Request(`https://skillx.test/api/v1/agentkit/kit-releases/engineer/${KD1}/bindings`, { headers: leaseHeaders(bad) });
    const bindings = await serveKitBindings(request, envOf(env) as never, { kit: "engineer", digest: KD1 });
    expect(bindings.status).toBe(429);
    expect(limiter.counts.get("lease-fail:ip:unknown")).toBe(3);
  });

  it("never mints a download URL that is already dead within the clock skew", async () => {
    const iat = now() - LEASE_MAX_AGE_SECONDS - 10;
    const token = await t.lease({ iat, nbf: iat, exp: now() + 3600 });
    const request = new Request(`https://skillx.test/api/v1/releases/${boundDigest}/artifact/url`, { method: "POST", headers: leaseHeaders(token) });
    const minted = await mintAction({ request, params: { digest: boundDigest }, context: ctx(TOKEN_ENV) } as never);
    expect(minted.status).toBe(403);
    expect(await codeOf(minted)).toBe("entitlement_required");
  });
});

describe("binding per release", () => {
  it("a later version of a bound package without a binding is not readable by the lease", async () => {
    expect((await t.publishKit("advise", { version: "0.3.0" })).status).toBe(200);
    const token = await t.lease();
    expect((await manifest(token)).status).toBe(200);
    const unbound = await manifest(token, undefined, "0.3.0");
    expect(unbound.status).toBe(403);
    expect(await codeOf(unbound)).toBe("entitlement_required");
  });
});
