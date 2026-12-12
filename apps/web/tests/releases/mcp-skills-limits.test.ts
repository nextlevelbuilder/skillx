/**
 * Frontmatter strictness and cost bounds of the MCP Skills extension: a
 * SKILL.md whose frontmatter does not render as JSON unchanged is not served,
 * an oversized SKILL.md or frontmatter is refused without taking its listing
 * page down, and `resources/list` pages with the same cursor as `skills/list`.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { SKILLS_PAGE_SIZE } from "~/lib/mcp/skills/skill-catalog";
import { createHarness, file, tarOf } from "./release-harness";
import { modernCall } from "./mcp-modern-helpers";

type Harness = Awaited<ReturnType<typeof createHarness>>;
let h: Harness;
let env: Record<string, unknown>;

beforeEach(async () => {
  h = await createHarness();
  env = { SKILLX_RELEASES_API: "1", DB: h.deps.db, R2: h.deps.bucket };
});

const SKILL_MD = "---\nname: demo\ndescription: Demo skill\n---\n# Demo\n";
const files = (skillMd = SKILL_MD) => [file("SKILL.md", skillMd), file("references/guide.md", "# Guide\n")];

async function publish(name: string, tree = files()) {
  const res = await h.upload(name, tarOf(tree), { metadata: { version: "1.0.0", visibility: "public" } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

const listUris = async () => (await modernCall(env, "skills/list")).json!.result;

describe("Skills extension cost bounds", () => {
  it("leaves out a release whose SKILL.md has no usable frontmatter", async () => {
    await publish("@alpha/nofm", files("# No frontmatter\n"));
    await publish("@alpha/alias", files("---\nname: demo\ndescription: &d x\nlicense: *d\n---\n"));
    await publish("@alpha/badname", files("---\nname: Not_Valid\ndescription: x\n---\n"));
    await publish("@alpha/anchor", files("---\nname: demo\ndescription: &d x\n---\n"));
    await publish("@alpha/set", files("---\nname: demo\ndescription: x\nkeys: !!set {a, b}\n---\n"));
    await publish("@alpha/warn", files("---\nname: demo\ndescription: x\nn: !!float 1\n---\n"));
    await publish("@alpha/bigint", files("---\nname: demo\ndescription: x\nn: 12345678901234567890\n---\n"));
    await publish("@alpha/dupe", files("---\nname: demo\ndescription: x\nname: demo\n---\n"));
    expect((await listUris()).skills).toEqual([]);
  });

  it("refuses an oversized frontmatter quickly, and still lists the rest of the page", async () => {
    const keys = Array.from({ length: 8000 }, (_, i) => `k${i}: ${i}`).join("\n");
    await publish("@alpha/a-huge-fm", files(`---\nname: demo\ndescription: x\n${keys}\n---\n`));
    await publish("@alpha/b-huge-md", files(`${SKILL_MD}${"x".repeat(1024 * 1024)}\n`));
    await publish("@alpha/c-fine");
    const started = performance.now();
    const result = await listUris();
    expect(performance.now() - started).toBeLessThan(2000);
    expect(result.skills.map((s: { uri: string }) => s.uri)).toEqual(["skill://alpha/c-fine/1.0.0/demo/SKILL.md"]);
    for (const uri of ["skill://alpha/a-huge-fm/1.0.0/demo/SKILL.md", "skill://alpha/b-huge-md/1.0.0/demo/SKILL.md"]) {
      const { json } = await modernCall(env, "skills/get", { uri });
      expect(json!.error, uri).toMatchObject({ code: -32602, data: { code: "not_a_skill" } });
    }
  });

  it("pages resources/list with the same cursor as skills/list", async () => {
    const names = Array.from({ length: SKILLS_PAGE_SIZE + 1 }, (_, i) => `@alpha/r${String(i).padStart(2, "0")}`);
    for (const name of names) await publish(name);
    const first = await modernCall(env, "resources/list");
    expect(first.json!.result.resources).toHaveLength(SKILLS_PAGE_SIZE);
    const cursor = first.json!.result.nextCursor;
    expect(cursor).toBe((await listUris()).nextCursor);
    const second = await modernCall(env, "resources/list", { cursor });
    expect(second.json!.result.resources.map((r: { uri: string }) => r.uri)).toEqual(["skill://alpha/r20/1.0.0/demo/SKILL.md"]);
    expect(second.json!.result.nextCursor).toBeUndefined();
  });

});
