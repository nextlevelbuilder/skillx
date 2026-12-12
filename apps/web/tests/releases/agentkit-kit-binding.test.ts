import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyKitBinding } from "@skillx/contracts";
import type { SkillxReleaseManifest } from "@skillx/contracts";
import { loader as bindingsLoader } from "~/routes/api.v1.agentkit-kit-bindings";
import { loader as manifestLoader } from "~/routes/api.v1.release-manifest";
import { KD1, KD2, LEASE_ENV, leaseHeaders, useLeaseHarness } from "./lease-harness";
import { TEST_KEY_ID, file, tarOf } from "./release-harness";

/**
 * Signed kit bindings: the `@agentkit` publisher declares the agentkit.best
 * kit release digests of a kit release (`kitReleaseDigests`), the registry
 * signs `skillx.kit-binding/v1` once, and a gateway holding a lease for one
 * `{kit, digest}` discovers the bound releases. Synthetic kits only.
 */

type LeaseHarness = Awaited<ReturnType<typeof useLeaseHarness>>;
let t: LeaseHarness;

beforeEach(async () => {
  t = await useLeaseHarness();
});

afterEach(() => vi.unstubAllGlobals());

function bindings(kit: string, digest: string, token: string | null, extra: Record<string, unknown> = LEASE_ENV) {
  const request = new Request(`https://skillx.test/api/v1/agentkit/kit-releases/${kit}/${digest}/bindings`, { headers: leaseHeaders(token) });
  return bindingsLoader({ request, params: { kit, digest }, context: { cloudflare: { env: t.env(extra) } } } as never);
}

const codeOf = async (res: { body: Record<string, any> } | Response) =>
  (res instanceof Response ? ((await res.json()) as Record<string, any>) : res.body).error?.code as string | undefined;

describe("publishing a kit binding", () => {
  it("refuses kitReleaseDigests outside a kit release from the kit source layout", async () => {
    const plain = await t.h.upload("@alpha/tool", tarOf([file("SKILL.md", "---\nname: tool\ndescription: t\n---\n")]), {
      metadata: { version: "1.0.0", kitReleaseDigests: [KD1] },
    });
    expect(plain.status).toBe(400);
    expect(await codeOf(plain)).toBe("release.invalid_metadata");
    const otherLayout = await t.publishKit("odd", { digests: [KD1], path: "skills/ak-odd" });
    expect(otherLayout.status).toBe(400);
  });

  it("refuses malformed digest lists", async () => {
    for (const digests of [[], ["1".repeat(64)], [`sha256:${"A".repeat(64)}`], "sha256:x", Array.from({ length: 65 }, (_, i) => `sha256:${i.toString(16).padStart(64, "0")}`)]) {
      const res = await t.publishKit("advise", { digests });
      expect(res.status, JSON.stringify(digests).slice(0, 40)).toBe(400);
    }
  });

  it("never changes a binding on replay", async () => {
    expect((await t.publishKit("advise", { digests: [KD1] })).status).toBe(200);
    const same = await t.publishKit("advise", { digests: [KD1, KD1] });
    expect(same.status).toBe(200);
    expect(same.body.created).toBe(false);
    expect((await t.publishKit("advise")).status).toBe(200);
    const changed = await t.publishKit("advise", { digests: [KD1, KD2] });
    expect(changed.status).toBe(409);
    expect(await codeOf(changed)).toBe("release.kit_binding_conflict");
    expect((await t.publishKit("plain")).status).toBe(200);
    expect(await codeOf(await t.publishKit("plain", { digests: [KD1] }))).toBe("release.kit_binding_conflict");
  });
});

describe("discovering bindings with a lease", () => {
  beforeEach(async () => {
    expect((await t.publishKit("advise", { digests: [KD1, KD2] })).status).toBe(200);
    expect((await t.publishKit("plan", { digests: [KD1] })).status).toBe(200);
    expect((await t.publishKit("later", { digests: [KD2] })).status).toBe(200);
    expect((await t.publishKit("copy", { kit: "marketing", digests: [KD1] })).status).toBe(200);
  });

  it("lists the signed bindings of exactly that kit release, verifiable against each manifest", async () => {
    const token = await t.lease();
    const res = await bindings("engineer", KD1, token);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    const body = (await res.json()) as { bindings: Array<{ identity: string; version: string; binding: string }> };
    expect(body.bindings.map((b) => b.identity)).toEqual(["@agentkit/advise", "@agentkit/plan"]);
    const keys = new Map([[TEST_KEY_ID, t.h.signingKey.publicKey]]);
    for (const entry of body.bindings) {
      const slug = entry.identity.slice("@agentkit/".length);
      const request = new Request(`https://skillx.test/api/v1/packages/${entry.identity}/releases/${entry.version}`, { headers: leaseHeaders(token) });
      const read = await manifestLoader({ request, params: { scope: "@agentkit", slug, version: entry.version }, context: { cloudflare: { env: t.env() } } } as never);
      expect(read.status).toBe(200);
      const manifest = (await read.json()) as SkillxReleaseManifest;
      expect(await verifyKitBinding(entry.binding, keys, { manifest })).toEqual({ valid: true, issues: [] });
    }
  });

  it("needs a lease naming that kit and digest", async () => {
    expect(await codeOf(await bindings("engineer", KD1, null))).toBe("entitlement_required");
    expect(await codeOf(await bindings("engineer", KD2, await t.lease()))).toBe("entitlement_required");
    expect(await codeOf(await bindings("marketing", KD1, await t.lease()))).toBe("entitlement_required");
    expect((await bindings("Engineer", KD1, await t.lease())).status).toBe(400);
  });

  it("is 404 while leases are off", async () => {
    expect((await bindings("engineer", KD1, await t.lease(), {})).status).toBe(404);
    expect((await bindings("engineer", KD1, await t.lease(), { ...LEASE_ENV, SKILLX_LEASE_AUDIENCES: " " })).status).toBe(404);
  });
});
