import { beforeEach, describe, expect, it } from "vitest";
import { FakeD1 } from "../releases/fake-d1";

const { action } = await import("~/routes/api.admin.seed");

let d1: FakeD1;

function seedRecord(overrides: Record<string, unknown> = {}) {
  return {
    name: "Deploy Helper",
    slug: "deploy-helper",
    description: "Deploys things",
    content: "# Deploy helper",
    author: "acme",
    source_url: "https://github.com/acme/skills/tree/main/skills/deploy-helper",
    category: "devops",
    ...overrides,
  };
}

async function seed(records: unknown[]): Promise<Response> {
  return action({
    request: new Request("https://skillx.test/api/admin/seed?skip_vectors=true", {
      method: "POST",
      headers: { "X-Admin-Secret": "s", "Content-Type": "application/json" },
      body: JSON.stringify(records),
    }),
    context: { cloudflare: { env: { ADMIN_SECRET: "s", DB: d1 } } },
    params: {},
  } as never) as Promise<Response>;
}

async function rows() {
  const { results } = await d1
    .prepare("SELECT id, slug FROM skills ORDER BY created_at")
    .all<{ id: string; slug: string }>();
  return results;
}

beforeEach(() => {
  d1 = new FakeD1();
});

describe("POST /api/admin/seed slug stability", () => {
  it("keeps the slug when the same source identity is seeded twice", async () => {
    expect((await seed([seedRecord()])).status).toBe(200);
    const [first] = await rows();
    expect(first.slug).toBe("deploy-helper");

    expect((await seed([seedRecord({ description: "Updated" })])).status).toBe(200);
    const after = await rows();
    expect(after).toEqual([{ id: first.id, slug: "deploy-helper" }]);

    const { results: aliases } = await d1.prepare("SELECT slug FROM skill_aliases").all();
    expect(aliases).toEqual([]);
  });

  it("still gives a different source identity its own slug when the requested slug is taken", async () => {
    await seed([seedRecord()]);
    await seed([
      seedRecord({ source_url: "https://github.com/other/skills/tree/main/skills/deploy-helper" }),
    ]);

    const slugs = (await rows()).map((r) => r.slug);
    expect(slugs).toHaveLength(2);
    expect(slugs[0]).toBe("deploy-helper");
    expect(slugs[1]).not.toBe("deploy-helper");
  });
});
