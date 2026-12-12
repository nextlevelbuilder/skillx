import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loader as manifestLoader } from "~/routes/api.v1.release-manifest";
import { loader as fileLoader } from "~/routes/api.v1.release-file";
import { loader as artifactLoader } from "~/routes/api.v1.release-artifact";
import { action as mintAction } from "~/routes/api.v1.release-download-url";
import { serveDownloadRedeem } from "~/lib/releases/release-download-url";
import { GATEWAY, KD1, KD2, LEASE_ENV, leaseHeaders, useLeaseHarness } from "./lease-harness";
import { file, tarOf } from "./release-harness";

/**
 * Lease-gated reads: `Authorization: AgentKit-Lease <jws>` reads exactly the
 * `@agentkit/*` kit releases whose signed kit binding lists a `{kit, digest}`
 * the lease names. Synthetic kits, key and gateway audience only.
 */

type LeaseHarness = Awaited<ReturnType<typeof useLeaseHarness>>;
let t: LeaseHarness;
let boundDigest: string;

beforeEach(async () => {
  t = await useLeaseHarness();
  const bound = await t.publishKit("advise", { digests: [KD2, KD1] });
  expect(bound.status).toBe(200);
  expect(bound.body.kitBinding).toEqual({ kit: "engineer", kitReleaseDigests: [KD1, KD2] });
  boundDigest = bound.body.releaseDigest as string;
  expect((await t.publishKit("unbound")).status).toBe(200);
});

afterEach(() => vi.unstubAllGlobals());

const ctx = (extra?: Record<string, unknown>) => ({ cloudflare: { env: t.env(extra) } });

function manifest(slug: string, token: string | null, extra?: Record<string, unknown>, version = "0.2.0") {
  const request = new Request(`https://skillx.test/api/v1/packages/@agentkit/${slug}/releases/${version}`, { headers: leaseHeaders(token) });
  return manifestLoader({ request, params: { scope: "@agentkit", slug, version }, context: ctx(extra) } as never);
}

async function expectRefused(res: Response) {
  expect(res.status).toBe(403);
  const body = (await res.json()) as { error: { code: string; message: string } };
  expect(body.error.code).toBe("entitlement_required");
  expect(body.error.message).toMatch(/lease/);
  expect(res.headers.get("Cache-Control")).toBe("no-store");
}

describe("a valid lease", () => {
  it("reads the bound manifest, file and artifact, never cacheable", async () => {
    const token = await t.lease();
    const res = await manifest("advise", token);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const pkg = "?package=@agentkit/advise";
    const fileReq = new Request(`https://skillx.test/api/v1/releases/${boundDigest}/files/notes.md${pkg}`, { headers: leaseHeaders(token) });
    const fileRes = await fileLoader({ request: fileReq, params: { digest: boundDigest }, context: ctx() } as never);
    expect(fileRes.status).toBe(200);
    expect(await fileRes.text()).toBe("synthetic advise\n");
    expect(fileRes.headers.get("Cache-Control")).toBe("private, no-store");
    const artReq = new Request(`https://skillx.test/api/v1/releases/${boundDigest}/artifact${pkg}`, { headers: leaseHeaders(token) });
    const artRes = await artifactLoader({ request: artReq, params: { digest: boundDigest }, context: ctx() } as never);
    expect(artRes.status).toBe(200);
    expect(artRes.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("mints a download URL bound to the lease's packages and expiry", async () => {
    const exp = Math.floor(Date.now() / 1000) + 120;
    const token = await t.lease({ exp });
    const env = { ...LEASE_ENV, SKILLX_TOKEN_SECRET: "test-token-secret-0123456789abcdef" };
    const request = new Request(`https://skillx.test/api/v1/releases/${boundDigest}/artifact/url`, { method: "POST", headers: leaseHeaders(token) });
    const minted = await mintAction({ request, params: { digest: boundDigest }, context: ctx(env) } as never);
    expect(minted.status).toBe(200);
    const { url, expiresAt } = (await minted.json()) as { url: string; expiresAt: string };
    expect(Date.parse(expiresAt)).toBe(exp * 1000);
    const redeem = (at: Date) => serveDownloadRedeem(new Request(url), t.env(env) as never, { token: url.slice(url.lastIndexOf("/") + 1) }, () => at);
    expect((await redeem(new Date())).status).toBe(200);
    expect((await redeem(new Date((exp + 1) * 1000))).status).toBe(404);
  });

  it("works with any configured audience and a lowercase scheme", async () => {
    const token = await t.lease({ aud: "https://other.test/mcp" });
    const request = new Request("https://skillx.test/api/v1/packages/@agentkit/advise/releases/0.2.0", { headers: { Authorization: `agentkit-lease ${token}` } });
    const res = await manifestLoader({ request, params: { scope: "@agentkit", slug: "advise", version: "0.2.0" }, context: ctx() } as never);
    expect(res.status).toBe(200);
  });
});

describe("a refused lease answers 403 entitlement_required", () => {
  it("when expired, beyond the 30 s skew", async () => {
    const now = Math.floor(Date.now() / 1000);
    await expectRefused(await manifest("advise", await t.lease({ iat: now - 3600, nbf: now - 3600, exp: now - 31 })));
  });

  it("when issued for another audience", async () => {
    await expectRefused(await manifest("advise", await t.lease({ aud: "https://skillx.sh/api" })));
    await expectRefused(await manifest("advise", await t.lease({ aud: [GATEWAY] })));
  });

  it("for another type or algorithm", async () => {
    await expectRefused(await manifest("advise", await t.lease({}, { typ: "at+jwt" })));
    await expectRefused(await manifest("advise", await t.lease({}, { alg: "HS256" })));
  });

  it("for a tampered payload or signature", async () => {
    const [head, , sig] = (await t.lease()).split(".");
    const forged = Buffer.from(JSON.stringify({ iss: "https://as.test", aud: GATEWAY, sub: "x", jti: "y", iat: 1, exp: 4102444800, packages: [{ id: "engineer", digest: KD1 }] })).toString("base64url");
    await expectRefused(await manifest("advise", `${head}.${forged}.${sig}`));
    await expectRefused(await manifest("advise", `${(await t.lease()).slice(0, -4)}AAAA`));
  });

  it("for a lifetime over 24 hours, or another issuer", async () => {
    const now = Math.floor(Date.now() / 1000);
    await expectRefused(await manifest("advise", await t.lease({ iat: now, exp: now + 24 * 3600 + 1 })));
    await expectRefused(await manifest("advise", await t.lease({ iss: "https://evil.test" })));
  });

  it("when it names the package's kit but another digest, or the release has no binding", async () => {
    await expectRefused(await manifest("advise", await t.lease({ packages: [{ id: "engineer", digest: `sha256:${"9".repeat(64)}` }] })));
    await expectRefused(await manifest("unbound", await t.lease()));
  });

  it("but a lease that does not name the package's kit gets the plain 404", async () => {
    const res = await manifest("advise", await t.lease({ packages: [{ id: "marketing", digest: KD1 }] }));
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_found");
  });
});

describe("unaffected surfaces", () => {
  it("off unless both the flag and an audience are set: the scheme is an unknown credential", async () => {
    const token = await t.lease();
    for (const extra of [{}, { ...LEASE_ENV, SKILLX_AGENTKIT_LEASES: "0" }, { ...LEASE_ENV, SKILLX_LEASE_AUDIENCES: "" }]) {
      const res = await manifest("advise", token, extra);
      expect(res.status).toBe(401);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_api_key");
    }
  });

  it("public releases stay public, and a lease never opens a non-kit private package", async () => {
    expect((await t.publishKit("open", { kit: "core", visibility: "public", digests: [KD1] })).status).toBe(200);
    const anonymous = await manifest("open", null);
    expect(anonymous.status).toBe(200);
    expect(anonymous.headers.get("Cache-Control")).toMatch(/^public/);
    expect((await manifest("open", await t.lease())).status).toBe(200);
    const secret = tarOf([file("SKILL.md", "---\nname: secret2\ndescription: synthetic\n---\n")]);
    expect((await t.h.upload("@alpha/secret2", secret, { visibility: "private" })).status).toBe(200);
    const request = new Request("https://skillx.test/api/v1/packages/@alpha/secret2/releases/1.0.0", { headers: leaseHeaders(await t.lease()) });
    const res = await manifestLoader({ request, params: { scope: "@alpha", slug: "secret2", version: "1.0.0" }, context: ctx() } as never);
    expect(res.status).toBe(404);
  });

  it("a lease is never a Bearer access token, and a missing credential keeps the 404", async () => {
    const request = new Request("https://skillx.test/api/v1/packages/@agentkit/advise/releases/0.2.0", { headers: { Authorization: `Bearer ${await t.lease({ aud: "https://skillx.sh/api" })}` } });
    const res = await manifestLoader({ request, params: { scope: "@agentkit", slug: "advise", version: "0.2.0" }, context: ctx({ ...LEASE_ENV, SKILLX_AGENTKIT_IDENTITY: "1" }) } as never);
    expect(res.status).toBe(401);
    expect((await manifest("advise", null)).status).toBe(404);
  });
});
