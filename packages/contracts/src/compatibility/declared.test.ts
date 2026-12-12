import { describe, expect, it } from "vitest";
import { compatibilityColumn, declarationFromFrontmatter, declarationFromPackageManifest, validDeclaration } from "./declared";

const md = (frontmatter: string) => `---\nname: demo\ndescription: Demo\n${frontmatter}---\n# Demo\n\ncompatible: { not: frontmatter }\n`;
const VALID = 'compatible:\n  agentkit:\n    status: declared\n    versions: ">=1.0.0"\n  codex:\n    status: unsupported\n';

describe("declarationFromFrontmatter", () => {
  it("reads a valid `compatible` map", () => {
    const read = declarationFromFrontmatter(md(VALID));
    expect(read.present).toBe(true);
    expect(read.declaration).toEqual({ agentkit: { status: "declared", versions: ">=1.0.0" }, codex: { status: "unsupported" } });
    expect(compatibilityColumn(read)).toBe('{"agentkit":{"status":"declared","versions":">=1.0.0"},"codex":{"status":"unsupported"}}');
  });

  it("accepts the `compatibility` alias, a BOM and CRLF line endings", () => {
    const text = `﻿${md(VALID.replace("compatible:", "compatibility:"))}`.replace(/\n/g, "\r\n");
    expect(declarationFromFrontmatter(text).declaration).toEqual({ agentkit: { status: "declared", versions: ">=1.0.0" }, codex: { status: "unsupported" } });
  });

  it("is deterministic for the same input", () => {
    expect(compatibilityColumn(declarationFromFrontmatter(md(VALID)))).toBe(compatibilityColumn(declarationFromFrontmatter(md(VALID))));
  });

  it.each([
    ["an invalid status", "compatible:\n  agentkit:\n    status: yes\n"],
    ["one invalid runtime among valid ones (never partial)", 'compatible:\n  agentkit:\n    status: declared\n  codex: true\n'],
    ["an unquoted numeric version range", "compatible:\n  agentkit:\n    status: declared\n    versions: 1.0\n"],
    ["a non-map value", "compatible: agentkit\n"],
    ["an empty map", "compatible: {}\n"],
    ["both keys at once", `${VALID}compatibility:\n  agentkit:\n    status: declared\n`],
  ])("stores NULL for %s", (_label, frontmatter) => {
    const read = declarationFromFrontmatter(md(frontmatter));
    expect(read.present).toBe(true);
    expect(compatibilityColumn(read)).toBeNull();
  });

  it.each([
    ["no frontmatter", "# Demo\n\ncompatible:\n  agentkit:\n    status: declared\n"],
    ["frontmatter without the key", md("")],
    ["unclosed frontmatter", "---\ncompatible:\n  agentkit:\n    status: declared\n"],
    ["unparseable YAML", md("compatible: [\n")],
  ])("declares nothing for %s (never inferred from the body)", (_label, text) => {
    const read = declarationFromFrontmatter(text);
    expect(read.present).toBe(false);
    expect(compatibilityColumn(read)).toBeNull();
  });
});

describe("declarationFromPackageManifest", () => {
  const manifest = (extra: Record<string, unknown>) => JSON.stringify({ schemaVersion: "skillx.package/v1", name: "@alpha/demo", version: "1.0.0", kind: "skill", ...extra });

  it("reads `compatible`", () => {
    expect(declarationFromPackageManifest(manifest({ compatible: { agentkit: { status: "declared" } } }))).toEqual({
      present: true,
      declaration: { agentkit: { status: "declared" } },
    });
  });

  it("is absent without `compatible` and null when invalid or unreadable", () => {
    expect(declarationFromPackageManifest(manifest({})).present).toBe(false);
    expect(declarationFromPackageManifest(manifest({ compatible: { agentkit: { status: "maybe" } } }))).toEqual({ present: true, declaration: null });
    expect(declarationFromPackageManifest("{not json")).toEqual({ present: true, declaration: null });
  });
});

describe("validDeclaration", () => {
  it("rejects values that are not JSON objects", () => {
    expect(validDeclaration(undefined)).toBeNull();
    expect(validDeclaration([{ status: "declared" }])).toBeNull();
    expect(validDeclaration({ agentkit: { status: "declared", requires: ["fs.read", { capability: "net" }] } })).toEqual({
      agentkit: { status: "declared", requires: ["fs.read", { capability: "net" }] },
    });
  });
});
