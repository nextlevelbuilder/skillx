import { beforeEach, describe, expect, it, vi } from "vitest";
import { loader } from "~/routes/api.search";
import { createHarness, file, tarOf } from "./release-harness";

let h: Awaited<ReturnType<typeof createHarness>>;
let key: string;

beforeEach(async () => {
  h = await createHarness();
  key = await h.createKey("user-a", null);
});

async function publish(slug: string, metadata = {}, tree = slug) {
  const bytes = tarOf([file("SKILL.md", `---\nname: ${tree}\ndescription: Demo skill\n---\n# Demo\n`)]);
  const res = await h.upload(`@alpha/${slug}`, bytes, { metadata: { version: "1.0.0", ...metadata } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

async function search(query: string, enabled = "1") {
  const env = { DB: h.deps.db, SKILLX_RELEASES_API: enabled };
  const request = new Request(`https://skillx.test/api/search?${query}`, { headers: { Authorization: `Bearer ${key}` } });
  const response = await loader({ request, context: { cloudflare: { env } } } as never);
  expect(response.status).toBe(200);
  return response.json();
}

describe("public release discovery in GET /api/search", () => {
  it("adds one bounded name lookup only on opt-in, even without a legacy match", async () => {
    await publish("a-plan");
    await publish("a-plan", { version: "2.0.0" });
    await publish("plan", { channel: "beta", version: "1.0.0-beta.1" });
    await publish("unrelated");
    await publish("code_review");
    await publish("a-code-review");
    const prepare = vi.spyOn(h.d1, "prepare");
    const legacy = { results: [], count: 0 };
    expect(await search("q=plan")).toEqual(legacy);
    expect(await search("q=plan&include_releases=1", "0")).toEqual(legacy);
    const lookups = () => prepare.mock.calls.filter(([sql]) => sql.includes("package_releases"));
    expect(await search(`q=${"a".repeat(257)}&include_releases=1`)).toEqual({ ...legacy, releasePackages: [] });
    expect(lookups()).toHaveLength(0);
    expect(await search("q=PLAN&include_releases=1")).toEqual({ ...legacy, releasePackages: ["@alpha/plan", "@alpha/a-plan"] });
    expect(lookups()).toHaveLength(1);
    expect(await search("q=plan&limit=1&include_releases=1")).toEqual({ ...legacy, releasePackages: ["@alpha/plan"] });
    expect(await search("q=a+plan&include_releases=1")).toEqual({ ...legacy, releasePackages: ["@alpha/a-plan"] });
    expect(await search("q=code+review&limit=1&include_releases=1")).toEqual({ ...legacy, releasePackages: ["@alpha/code_review"] });
    expect(await search("q=%25&include_releases=1")).toEqual({ ...legacy, releasePackages: [] });
  });

  it("preserves listing search if release storage is unavailable", async () => {
    const legacy = await search("q=plan");
    h.d1.raw.exec("ALTER TABLE package_releases RENAME TO unavailable_releases");
    expect(await search("q=plan&include_releases=1")).toEqual(legacy);
  });

  it("omits non-public or unavailable releases even for the publisher owner", async () => {
    await publish("plan-private", { visibility: "private" });
    await publish("plan-unlisted", { visibility: "unlisted" });
    await publish("plan-hook", { kind: "hook-pack" });
    for (const slug of ["plan-deleted", "plan-suspended", "plan-yanked", "plan-unsigned", "plan-blocked"]) await publish(slug);
    await publish("other", { visibility: "private", version: "2.0.0" }, "plan-blocked");
    h.d1.raw.exec(`
      UPDATE packages SET deleted_at = 1 WHERE name = '@alpha/plan-deleted';
      UPDATE packages SET publisher_id = 'pub-gone' WHERE name = '@alpha/plan-suspended';
      UPDATE package_releases SET release_state = 'yanked' WHERE package_id IN (SELECT id FROM packages WHERE name = '@alpha/plan-yanked');
      UPDATE package_releases SET signed_manifest_key = NULL WHERE package_id IN (SELECT id FROM packages WHERE name = '@alpha/plan-unsigned');
      UPDATE package_releases SET release_state = 'quarantined' WHERE version = '2.0.0';
    `);
    expect(await search("q=plan&include_releases=1")).toEqual({ results: [], count: 0, releasePackages: [] });
  });
});
