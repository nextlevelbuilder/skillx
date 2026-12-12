/**
 * The MCP Skills extension (`skills/list`, `skills/get`) and `resources/*`
 * against real releases: the access rules of the release API, manifests and
 * digests from the signed release, and the anonymous-only boundary.
 */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { SKILLS_PAGE_SIZE } from "~/lib/mcp/skills/skill-catalog";
import { blobKey } from "~/lib/releases/r2-create-only";
import { createHarness, file, tarOf } from "./release-harness";
import { modernCall } from "./mcp-modern-helpers";

type Harness = Awaited<ReturnType<typeof createHarness>>;
let h: Harness;
let env: Record<string, unknown>;

beforeEach(async () => {
  h = await createHarness();
  env = { SKILLX_RELEASES_API: "1", DB: h.deps.db, R2: h.deps.bucket };
});

const SKILL_MD = "---\nname: demo\ndescription: Demo skill\nlicense: MIT\nmetadata:\n  tags: [a, b]\n---\n# Demo\n\nRead `references/guide.md`.\n";
const GUIDE = "# Guide\n";
const BINARY = new Uint8Array([0, 255, 1, 254]);
const files = (skillMd = SKILL_MD) => [file("SKILL.md", skillMd), file("references/guide.md", GUIDE), file("assets/logo.bin", BINARY)];

async function publish(name = "@alpha/demo", version = "1.0.0", tree = files(), extra: Record<string, unknown> = {}) {
  const res = await h.upload(name, tarOf(tree), { metadata: { version, visibility: "public", ...extra } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { releaseDigest: string; state: string };
}

const sql = (statement: string, ...params: Array<string | number | null>) => h.d1.raw.prepare(statement).run(...params);
const sha = (bytes: string | Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const URI = "skill://alpha/demo/1.0.0/demo/SKILL.md";
const listUris = async (cursor?: string) => {
  const { json } = await modernCall(env, "skills/list", cursor ? { cursor } : {});
  return json!.result;
};

describe("skills/list", () => {
  it("lists a public skill release with verbatim frontmatter and a complete manifest", async () => {
    const { releaseDigest } = await publish();
    const result = await listUris();
    expect(result).toMatchObject({ resultType: "complete", ttlMs: expect.any(Number), cacheScope: "public" });
    expect(result.nextCursor).toBeUndefined();
    expect(result.skills).toHaveLength(1);
    const [skill] = result.skills;
    expect(skill.uri).toBe(URI);
    expect(skill.frontmatter).toEqual({ name: "demo", description: "Demo skill", license: "MIT", metadata: { tags: ["a", "b"] } });
    expect(skill.resources).toEqual([
      { uri: "skill://alpha/demo/1.0.0/demo/SKILL.md", digest: sha(SKILL_MD), size: Buffer.byteLength(SKILL_MD) },
      { uri: "skill://alpha/demo/1.0.0/demo/assets/logo.bin", digest: sha(BINARY), size: 4 },
      { uri: "skill://alpha/demo/1.0.0/demo/references/guide.md", digest: sha(GUIDE), size: Buffer.byteLength(GUIDE) },
    ].sort((a, b) => (a.uri < b.uri ? -1 : 1)));
    expect(skill._meta["io.modelcontextprotocol.skills/release"]).toMatchObject({ package: "@alpha/demo", version: "1.0.0", releaseDigest });
  });

  it("lists the newest stable published version and skips yanked, beta and quarantined releases", async () => {
    await publish("@alpha/demo", "1.0.0");
    await publish("@alpha/demo", "1.1.0");
    await publish("@alpha/demo", "1.2.0");
    await publish("@alpha/demo", "1.3.0");
    sql("UPDATE package_releases SET release_state = 'yanked' WHERE version = '1.3.0'");
    sql("UPDATE package_releases SET channel = 'beta' WHERE version = '1.2.0'");
    const leaky = await publish("@alpha/demo", "1.4.0", [...files(), file("config.env", `AWS_KEY=AKIA${"ABCDEFGHIJKLMNOP"}\n`)]);
    expect(leaky.state).toBe("quarantined");
    const result = await listUris();
    expect(result.skills.map((s: { uri: string }) => s.uri)).toEqual(["skill://alpha/demo/1.1.0/demo/SKILL.md"]);
  });

  it("never lists unlisted, private, deleted, non-skill or revoked-publisher packages", async () => {
    await publish("@alpha/unlisted", "1.0.0", files(), { visibility: "unlisted" });
    await publish("@alpha/private", "1.0.0", files(), { visibility: "private" });
    await publish("@alpha/deleted");
    sql("UPDATE packages SET deleted_at = 1 WHERE name = '@alpha/deleted'");
    await publish("@alpha/hooks", "1.0.0", files(), { kind: "hook-pack" });
    // Published while active, then moved under the suspended publisher.
    await publish("@alpha/moved");
    sql("UPDATE packages SET publisher_id = 'pub-gone' WHERE name = '@alpha/moved'");

    expect((await listUris()).skills).toEqual([]);
  });

  it("leaves out a release whose SKILL.md has no usable frontmatter", async () => {
    await publish("@alpha/nofm", "1.0.0", files("# No frontmatter\n"));
    await publish("@alpha/alias", "1.0.0", files("---\nname: demo\ndescription: &d x\nlicense: *d\n---\n"));
    await publish("@alpha/badname", "1.0.0", files("---\nname: Not_Valid\ndescription: x\n---\n"));
    expect((await listUris()).skills).toEqual([]);
  });

  it("pages in stable name order with an opaque cursor, and refuses a forged cursor", async () => {
    const names = Array.from({ length: SKILLS_PAGE_SIZE + 2 }, (_, i) => `@alpha/s${String(i).padStart(2, "0")}`);
    for (const name of names) await publish(name);

    const first = await listUris();
    expect(first.skills).toHaveLength(SKILLS_PAGE_SIZE);
    expect(typeof first.nextCursor).toBe("string");
    const second = await listUris(first.nextCursor);
    expect(second.nextCursor).toBeUndefined();
    const seen = [...first.skills, ...second.skills].map((s: { uri: string }) => s.uri);
    expect(seen).toEqual(names.map((n) => `skill://alpha/${n.slice(7)}/1.0.0/demo/SKILL.md`));

    const forged = await modernCall(env, "skills/list", { cursor: "not-a-cursor" });
    expect(forged.json!.error.code).toBe(-32602);
  });

  it("returns the SKILL.md resources of the same page from resources/list", async () => {
    await publish();
    const { json } = await modernCall(env, "resources/list");
    expect(json!.result.resources).toEqual([
      { uri: URI, name: "demo", description: "Demo skill", mimeType: "text/markdown", size: Buffer.byteLength(SKILL_MD) },
    ]);
  });
});

describe("skills/get", () => {
  it("returns the same entry as the listing", async () => {
    await publish();
    const listed = (await listUris()).skills[0];
    const { json } = await modernCall(env, "skills/get", { uri: URI });
    expect(json!.result).toMatchObject({ resultType: "complete", cacheScope: "public", skill: listed });
  });

  it("serves an unlisted package by direct URI without a shared cache", async () => {
    await publish("@alpha/hidden", "1.0.0", files(), { visibility: "unlisted" });
    const { json } = await modernCall(env, "skills/get", { uri: "skill://alpha/hidden/1.0.0/demo/SKILL.md" });
    expect(json!.result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
  });

  it("answers a private package exactly like an unknown one, whatever credential is sent", async () => {
    await publish("@alpha/secret", "1.0.0", files(), { visibility: "private" });
    const secret = await modernCall(env, "skills/get", { uri: "skill://alpha/secret/1.0.0/demo/SKILL.md" }, { headers: { Authorization: `Bearer ${h.alphaKey}` } });
    const unknown = await modernCall(env, "skills/get", { uri: "skill://alpha/nope/1.0.0/demo/SKILL.md" });
    expect(secret.json!.error).toEqual(unknown.json!.error);
    expect(secret.json!.error).toMatchObject({ code: -32602, data: { code: "not_found" } });
  });

  it.each([
    ["quarantined", "UPDATE package_releases SET release_state = 'quarantined'", "release_quarantined"],
    ["yanked", "UPDATE package_releases SET release_state = 'yanked'", "release_yanked"],
    ["publisher suspended", "UPDATE publishers SET state = 'suspended' WHERE handle = 'alpha'", "publisher_revoked"],
    ["draft", "UPDATE package_releases SET release_state = 'draft'", "not_found"],
  ])("refuses a %s release with -32602 and its code", async (_label, statement, code) => {
    await publish();
    sql(statement);
    const { json } = await modernCall(env, "skills/get", { uri: URI });
    expect(json!.error).toMatchObject({ code: -32602, data: { code } });
  });

  it("refuses a URI whose name segment, file or spelling does not match", async () => {
    await publish();
    for (const uri of [
      "skill://alpha/demo/1.0.0/other/SKILL.md",
      "skill://alpha/demo/1.0.0/demo/references/guide.md",
      "skill://alpha/demo/1.0.0/demo/%53KILL.md",
      "skill://alpha/demo/1.0.0/demo/../demo/SKILL.md",
      "https://skillx.sh/demo/SKILL.md",
    ]) {
      const { json } = await modernCall(env, "skills/get", { uri });
      expect(json!.error?.code, uri).toBe(-32602);
    }
  });
});

describe("resources/read", () => {
  it("returns SKILL.md and supporting files whose bytes match the manifest", async () => {
    await publish();
    const skill = (await listUris()).skills[0];
    for (const entry of skill.resources) {
      const { json } = await modernCall(env, "resources/read", { uri: entry.uri });
      const [content] = json!.result.contents;
      const bytes = "text" in content ? Buffer.from(content.text, "utf8") : Buffer.from(content.blob, "base64");
      expect(content.uri).toBe(entry.uri);
      expect(bytes.length).toBe(entry.size);
      expect(sha(bytes)).toBe(entry.digest);
    }
    const md = await modernCall(env, "resources/read", { uri: URI });
    expect(md.json!.result.contents[0].mimeType).toBe("text/markdown");
  });

  it("refuses a file that is not in the manifest and a quarantined release", async () => {
    await publish();
    const missing = await modernCall(env, "resources/read", { uri: "skill://alpha/demo/1.0.0/demo/secret.txt" });
    expect(missing.json!.error).toMatchObject({ code: -32602, data: { code: "not_found" } });
    sql("UPDATE package_releases SET release_state = 'quarantined'");
    const blocked = await modernCall(env, "resources/read", { uri: URI });
    expect(blocked.json!.error).toMatchObject({ code: -32602, data: { code: "release_quarantined" } });
  });

  it("never serves stored bytes that no longer match the signed manifest", async () => {
    await publish();
    const hex = sha(GUIDE).slice(7);
    // Same size, different bytes: only the digest check can catch it.
    const stored = h.r2.objects.get(blobKey(hex))!;
    h.r2.objects.set(blobKey(hex), { ...stored, bytes: new TextEncoder().encode("# Gxide\n") });
    const { json } = await modernCall(env, "resources/read", { uri: "skill://alpha/demo/1.0.0/demo/references/guide.md" });
    expect(json!.error).toEqual({ code: -32603, message: "Internal error" });
  });
});
