/**
 * Listing writers fill `skills.compatibility_json` from the SKILL.md
 * frontmatter declaration (create via GitHub import, create/sync via seed),
 * and every read surface (catalog index, llms.txt, `.md`, MCP) then reports
 * the declared status instead of `unknown`. Runs the real migrations, writers
 * and readers against an in-memory D1.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getDb } from "~/lib/db";
import { skills } from "~/lib/db/schema";
import { insertAndIndexSkill } from "~/lib/github/skill-insert";
import { fetchPublicCatalogIndex } from "~/lib/catalog/public-catalog-index";
import { renderLlmsTxt } from "~/lib/markdown/llms-txt";
import { handleSkillMarkdown } from "~/lib/markdown/skill-markdown-handler";
import { callTool } from "~/lib/mcp/tools";
import { action as seedAction } from "~/routes/api.admin.seed";
import { FakeD1 } from "../releases/fake-d1";

const DECLARED = 'compatible:\n  agentkit:\n    status: declared\n    versions: ">=1.0.0"\n';
const skillMd = (frontmatter = "") => `---\nname: demo\ndescription: Demo skill\n${frontmatter}---\n# Demo\n\nBody.\n`;
const unavailable = () => {
  throw new Error("not available in tests");
};

let d1: FakeD1;
let env: Env;

beforeEach(() => {
  d1 = new FakeD1();
  env = { DB: d1.asD1(), ADMIN_SECRET: "test-admin-secret", VECTORIZE: { upsert: unavailable }, AI: { run: unavailable } } as unknown as Env;
});

const storedFor = async (slug: string) =>
  (await getDb(env.DB).select({ value: skills.compatibility_json }).from(skills).where(eq(skills.slug, slug)))[0]?.value ?? null;

function ghSkill(slug: string, content: string) {
  return {
    name: slug,
    slug,
    description: "Demo skill",
    content,
    author: "alpha",
    source_url: `https://github.com/alpha/skills/tree/main/${slug}`,
    source_repo: "alpha/skills",
    source_path: slug,
    category: "testing",
    install_command: `skillx use ${slug}`,
    github_stars: 0,
  };
}

/** The seeded row, found by its source identity (a re-seed may move its slug). */
const seededValue = () => {
  const rows = d1.raw.prepare("SELECT compatibility_json AS value FROM skills WHERE source_repo = 'alpha/skills' AND source_path = 'seeded'").all() as Array<{ value: string | null }>;
  expect(rows).toHaveLength(1);
  return rows[0]!.value;
};

async function seed(content: string) {
  const request = new Request("https://skillx.test/api/admin/seed?skip_vectors=true", {
    method: "POST",
    headers: { "X-Admin-Secret": "test-admin-secret", "Content-Type": "application/json" },
    body: JSON.stringify([
      { name: "Seeded", slug: "seeded", description: "Seeded skill", content, author: "alpha", source_url: "https://github.com/alpha/skills/tree/main/seeded", category: "testing" },
    ]),
  });
  const res = await seedAction({ request, context: { cloudflare: { env } }, params: {} } as never);
  expect(res.status).toBe(200);
}

describe("listing compatibility writers", () => {
  it("GitHub import stores a valid frontmatter declaration and NULL for an invalid one", async () => {
    await insertAndIndexSkill(env, getDb(env.DB), ghSkill("declares", skillMd(DECLARED)));
    await insertAndIndexSkill(env, getDb(env.DB), ghSkill("invalid", skillMd("compatible:\n  agentkit:\n    status: maybe\n")));
    await insertAndIndexSkill(env, getDb(env.DB), ghSkill("silent", skillMd()));
    expect(await storedFor("declares")).toBe('{"agentkit":{"status":"declared","versions":">=1.0.0"}}');
    expect(await storedFor("invalid")).toBeNull();
    expect(await storedFor("silent")).toBeNull();
  });

  it("seed create and sync recompute the column on every upsert, idempotently", async () => {
    await seed(skillMd(DECLARED));
    expect(seededValue()).toBe('{"agentkit":{"status":"declared","versions":">=1.0.0"}}');
    await seed(skillMd(DECLARED));
    expect(seededValue()).toBe('{"agentkit":{"status":"declared","versions":">=1.0.0"}}');
    await seed(skillMd());
    expect(seededValue()).toBeNull();
    await seed(skillMd(DECLARED.replace("compatible:", "compatibility:")));
    expect(seededValue()).toBe('{"agentkit":{"status":"declared","versions":">=1.0.0"}}');
  });
});

describe("read surfaces show the declared status", () => {
  beforeEach(async () => {
    await insertAndIndexSkill(env, getDb(env.DB), ghSkill("declares", skillMd(DECLARED)));
  });

  it("catalog index and llms.txt", async () => {
    const { entries } = await fetchPublicCatalogIndex(getDb(env.DB), { limit: 10 });
    const entry = entries.find((e) => e.slug === "declares");
    expect(entry?.compatibility?.map((s) => [s.runtime, s.status])).toEqual([["agentkit", "declared"]]);
    expect(renderLlmsTxt("https://skillx.test", entries, false)).toContain("(agentkit: declared)");
  });

  it("the .md page", async () => {
    const res = await handleSkillMarkdown(new Request("https://skillx.test/skills/declares.md"), env, "declares");
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toMatch(/agentkit/);
    expect(body).toMatch(/declared/);
  });

  it("MCP check_compatibility and get_package", async () => {
    const ctx = { env, userId: null };
    const check = await callTool("check_compatibility", { slug: "declares", target: "agentkit@1.2.0" }, ctx);
    expect(JSON.parse(check.content[0].text).status).toBe("declared");
    const pkg = JSON.parse((await callTool("get_package", { slug: "declares" }, ctx)).content[0].text);
    expect(pkg.compatibility.declared.map((s: { runtime: string; status: string }) => [s.runtime, s.status])).toEqual([["agentkit", "declared"]]);
  });
});
