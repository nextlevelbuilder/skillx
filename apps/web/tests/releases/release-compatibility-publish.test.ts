/**
 * Publish stores the publisher's declared compatibility in
 * `package_releases.compatibility_json`, read from the uploaded tree
 * (`skillx.json` `compatible`, else SKILL.md frontmatter). An invalid
 * declaration stores NULL, and the signed manifest bytes never carry it.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { parseDeclaration } from "~/lib/compatibility/compatibility-service";
import { createHarness, file, tarOf } from "./release-harness";

type Harness = Awaited<ReturnType<typeof createHarness>>;
let h: Harness;

beforeEach(async () => {
  h = await createHarness();
});

const skillMd = (frontmatter = "") => `---\nname: demo\ndescription: Demo skill\n${frontmatter}---\n# Demo\n`;
const DECLARED = 'compatible:\n  agentkit:\n    status: declared\n    versions: ">=1.0.0"\n';
const manifest = (compatible?: unknown) =>
  JSON.stringify({ schemaVersion: "skillx.package/v1", name: "@alpha/compat", version: "1.0.0", kind: "skill", ...(compatible === undefined ? {} : { compatible }) });

async function publish(files: Parameters<typeof tarOf>[0], version = "1.0.0") {
  const res = await h.upload("@alpha/compat", tarOf(files), { version });
  expect(res.status).toBe(200);
  return res;
}

const stored = (version = "1.0.0") =>
  (h.d1.raw.prepare("SELECT compatibility_json FROM package_releases WHERE version = ?").get(version) as { compatibility_json: string | null }).compatibility_json;

describe("declared compatibility on release publish", () => {
  it("stores a valid SKILL.md frontmatter declaration that the readers accept", async () => {
    await publish([file("SKILL.md", skillMd(DECLARED))]);
    expect(stored()).toBe('{"agentkit":{"status":"declared","versions":">=1.0.0"}}');
    expect(parseDeclaration(stored())).toEqual({ agentkit: { status: "declared", versions: ">=1.0.0" } });
  });

  it("stores NULL for an invalid declaration, never a partial map", async () => {
    await publish([file("SKILL.md", skillMd(`${DECLARED}  codex:\n    status: maybe\n`))]);
    expect(stored()).toBeNull();
  });

  it("stores NULL when nothing is declared", async () => {
    await publish([file("SKILL.md", skillMd())]);
    expect(stored()).toBeNull();
  });

  it("prefers skillx.json `compatible`, and its invalid value is NULL rather than a SKILL.md fallback", async () => {
    await publish([file("SKILL.md", skillMd(DECLARED)), file("skillx.json", manifest({ codex: { status: "unsupported" } }))]);
    expect(stored()).toBe('{"codex":{"status":"unsupported"}}');
    await publish([file("SKILL.md", skillMd(DECLARED)), file("skillx.json", manifest({ codex: { status: "maybe" } }))], "1.0.1");
    expect(stored("1.0.1")).toBeNull();
  });

  it("falls back to SKILL.md when skillx.json declares nothing", async () => {
    await publish([file("SKILL.md", skillMd(DECLARED)), file("skillx.json", manifest())]);
    expect(parseDeclaration(stored())).toEqual({ agentkit: { status: "declared", versions: ">=1.0.0" } });
  });

  it("keeps the declaration out of the signed manifest", async () => {
    const res = await publish([file("SKILL.md", skillMd(DECLARED))]);
    const bytes = h.r2.objects.get(res.body.manifestKey as string)!.bytes;
    const signed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    expect(Object.keys(signed)).not.toContain("compatible");
    expect(Object.keys(signed)).not.toContain("compatibility");
  });

  it("is idempotent: a replay of the same version neither fails nor rewrites the row", async () => {
    const files = [file("SKILL.md", skillMd(DECLARED))];
    await publish(files);
    const replay = await publish(files);
    expect(replay.body.created).toBe(false);
    expect(parseDeclaration(stored())).toEqual({ agentkit: { status: "declared", versions: ">=1.0.0" } });
  });

  it("treats an empty skillx.json `compatible: {}` as declaring nothing, without the SKILL.md fallback", async () => {
    await publish([file("SKILL.md", skillMd(DECLARED)), file("skillx.json", manifest({}))]);
    expect(stored()).toBeNull();
  });

  it("stores NULL for runtime keys or ranges outside the write-path grammar", async () => {
    await publish([file("SKILL.md", skillMd('compatible:\n  "a\\nb](x)":\n    status: declared\n'))]);
    expect(stored()).toBeNull();
    await publish([file("SKILL.md", skillMd('compatible:\n  agentkit:\n    status: declared\n    versions: ">=1\\n# x"\n'))], "1.0.1");
    expect(stored("1.0.1")).toBeNull();
  });

  it("publishes an oversized frontmatter quickly with NULL, and reads a declaration ahead of a large body", async () => {
    const keys = Array.from({ length: 20_000 }, (_, i) => `  k${i}: v\n`).join("");
    const started = performance.now();
    await publish([file("SKILL.md", skillMd(`${DECLARED}other:\n${keys}`))]);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(stored()).toBeNull();
    await publish([file("SKILL.md", `${skillMd(DECLARED)}${"body line\n".repeat(100_000)}`)], "1.0.1");
    expect(parseDeclaration(stored("1.0.1"))).toEqual({ agentkit: { status: "declared", versions: ">=1.0.0" } });
  });
});
