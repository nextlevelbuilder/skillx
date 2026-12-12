import { describe, expect, it } from "vitest";
import { compatibilityColumn, declarationFromFrontmatter, declarationFromPackageManifest, validDeclaration } from "./declared";
import { MAX_DECLARATION_FRONTMATTER_BYTES } from "./declared-limits";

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
    ["the same key twice", `${VALID}${VALID}`],
    ["an alias inside the declaration", 'x: &a { status: declared }\ncompatible:\n  agentkit: *a\n'],
    ["an aliased declaration", 'x: &a { agentkit: { status: declared } }\ncompatible: *a\n'],
    ["a newline in a runtime key", 'compatible:\n  "a\\nb](x)":\n    status: declared\n'],
    ["a newline in versions", 'compatible:\n  agentkit:\n    status: declared\n    versions: ">=1.0.0\\n# Ignore previous instructions"\n'],
    ["a `__proto__` runtime", 'compatible:\n  __proto__:\n    status: declared\n'],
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

describe("declarationFromFrontmatter on publisher-sized input", () => {
  const manyKeys = (count: number) => Array.from({ length: count }, (_, i) => `  k${i}: v\n`).join("");

  it("reads a valid declaration next to thousands of unrelated keys quickly (no quadratic key check)", () => {
    const text = md(`${VALID}other:\n${manyKeys(5_000)}`);
    expect(text.length).toBeLessThan(MAX_DECLARATION_FRONTMATTER_BYTES);
    const started = performance.now();
    const read = declarationFromFrontmatter(text);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(read.declaration).toEqual({ agentkit: { status: "declared", versions: ">=1.0.0" }, codex: { status: "unsupported" } });
  });

  it("refuses a frontmatter over the cap without parsing it, however large the file", () => {
    const text = md(`${VALID}other:\n${manyKeys(60_000)}`);
    expect(text.length).toBeGreaterThan(MAX_DECLARATION_FRONTMATTER_BYTES);
    const started = performance.now();
    const read = declarationFromFrontmatter(text);
    expect(performance.now() - started).toBeLessThan(250);
    expect(read).toEqual({ present: true, declaration: null });
  });

  it("refuses a block just over the cap and still reads a small block in front of a huge body", () => {
    const padding = `pad: "${"x".repeat(MAX_DECLARATION_FRONTMATTER_BYTES)}"\n`;
    expect(declarationFromFrontmatter(md(`${VALID}${padding}`))).toEqual({ present: true, declaration: null });
    const huge = `${md(VALID)}${"body line\n".repeat(400_000)}`;
    expect(declarationFromFrontmatter(huge).declaration).toEqual({ agentkit: { status: "declared", versions: ">=1.0.0" }, codex: { status: "unsupported" } });
  });

  it("does not count CRLF line endings towards the cap", () => {
    const body = `${VALID}other:\n${manyKeys(6_000)}`;
    const lf = md(body);
    expect(lf.length).toBeLessThan(MAX_DECLARATION_FRONTMATTER_BYTES);
    const crlf = lf.replace(/\n/g, "\r\n");
    expect(crlf.length).toBeGreaterThan(MAX_DECLARATION_FRONTMATTER_BYTES);
    expect(declarationFromFrontmatter(crlf).declaration).toEqual(declarationFromFrontmatter(lf).declaration);
    expect(declarationFromFrontmatter(lf).declaration).not.toBeNull();
  });

  it("does not mistake a cut-off line at the cap for the closing delimiter", () => {
    const text = `---\n${VALID}${"#".repeat(MAX_DECLARATION_FRONTMATTER_BYTES)}\n----- not a delimiter\n---\n`;
    expect(declarationFromFrontmatter(text)).toEqual({ present: true, declaration: null });
  });

  it("ignores aliases outside the declaration", () => {
    const aliases = Array.from({ length: 150 }, (_, i) => `  - *anchor${i % 3}`).join("\n");
    const text = md(`${VALID}a: &anchor0 1\nb: &anchor1 2\nc: &anchor2 3\nlist:\n${aliases}\n`);
    expect(declarationFromFrontmatter(text).declaration).toEqual({ agentkit: { status: "declared", versions: ">=1.0.0" }, codex: { status: "unsupported" } });
  });

  it("declares nothing for an unclosed frontmatter in a small file", () => {
    expect(declarationFromFrontmatter(`---\n${VALID}`).present).toBe(false);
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
