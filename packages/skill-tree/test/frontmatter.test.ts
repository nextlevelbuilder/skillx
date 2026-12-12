import { describe, expect, it } from "vitest";
import { FRONTMATTER_LIMITS, parseStrictFrontmatter } from "../src/index";

const md = (body: string) => `---\nname: demo\ndescription: d\n${body}---\n# Demo\n`;
const refusal = (text: string) => {
  const result = parseStrictFrontmatter(text);
  return result.ok ? null : result.refusal;
};

describe("parseStrictFrontmatter", () => {
  it("accepts a plain mapping with a BOM and CRLF, verbatim", () => {
    const result = parseStrictFrontmatter("\uFEFF---\r\nname: demo\r\ndescription: Does a thing\r\nmetadata:\r\n  tags: [a, b]\r\n  n: 1.5\r\n---\r\n");
    expect(result).toEqual({ ok: true, data: { name: "demo", description: "Does a thing", metadata: { tags: ["a", "b"], n: 1.5 } } });
  });

  it("finds missing and unclosed blocks", () => {
    expect(refusal("# no frontmatter\n")).toBe("missing");
    expect(refusal("---js\nname: x\n---\n")).toBe("missing");
    expect(refusal("---\nname: demo\n")).toBe("unclosed");
  });

  it("refuses every explicit tag, including yaml.org collection tags", () => {
    for (const body of ["a: !!str x\n", "a: !!set {x, y}\n", "a: !!omap [{x: 1}]\n", "a: !!pairs [{x: 1}]\n", "a: !foo x\n", "a: !!js/function f\n"]) {
      expect(["tag", "yaml_error"], body).toContain(refusal(md(body)));
    }
  });

  it("refuses parser warnings such as an unresolvable tag", () => {
    expect(refusal(md("a: !!float 1\n"))).toBe("yaml_error");
  });

  it("refuses anchors, aliases and alias bombs", () => {
    expect(refusal(md("a: &x 1\nb: *x\n"))).toBe("alias");
    expect(refusal(md("a: &x 1\n"))).toBe("alias");
    const laughs = "a: &a [x, x, x]\nb: &b [*a, *a, *a]\nc: [*b, *b, *b]\n";
    expect(refusal(md(laughs))).toBe("alias");
  });

  it("refuses duplicate keys at any depth, and allows the same key in sibling maps", () => {
    expect(refusal(md("name: again\n"))).toBe("duplicate_key");
    expect(refusal(md("m:\n  k: 1\n  k: 2\n"))).toBe("duplicate_key");
    expect(parseStrictFrontmatter(md("x: {k: 1}\ny: {k: 2}\n")).ok).toBe(true);
  });

  it("refuses non-string keys, non-finite numbers and unsafe integers", () => {
    expect(refusal(md("1: x\n"))).toBe("non_string_key");
    expect(refusal(md("? [a]\n: 1\n"))).toBe("non_string_key");
    expect(refusal(md("n: .inf\n"))).toBe("unsafe_value");
    expect(refusal(md("n: .nan\n"))).toBe("unsafe_value");
    expect(refusal(md("n: 12345678901234567890\n"))).toBe("unsafe_value");
    expect(parseStrictFrontmatter(md(`n: ${Number.MAX_SAFE_INTEGER}\n`)).ok).toBe(true);
  });

  it("refuses non-mappings and multiple documents", () => {
    expect(refusal("---\n- a\n---\n")).toBe("not_mapping");
    expect(refusal("---\n---\n")).toBe("not_mapping");
    expect(refusal("---\na: 1\n...\nb: 2\n---\n")).toBe("yaml_error");
  });

  it("refuses a block over the line or byte limit without parsing it", () => {
    const lines = Array.from({ length: FRONTMATTER_LIMITS.maxLines + 1 }, (_, i) => `k${i}: 1`).join("\n");
    expect(refusal(`---\n${lines}\n---\n`)).toBe("too_large");
    expect(refusal(`---\nname: demo\ndescription: ${"x".repeat(FRONTMATTER_LIMITS.maxBytes)}\n---\n`)).toBe("too_large");
    // Multi-byte characters count in UTF-8 bytes.
    expect(refusal(`---\ndescription: ${"é".repeat(FRONTMATTER_LIMITS.maxBytes / 2)}\n---\n`)).toBe("too_large");
    // An unclosed huge file stops at the limit instead of scanning everything.
    expect(refusal(`---\n${"a: 1\n".repeat(200_000)}`)).toBe("too_large");
  });

  it("parses a many-key block at the limit in linear time", () => {
    const keys = Array.from({ length: FRONTMATTER_LIMITS.maxLines - 3 }, (_, i) => `k${i}: ${i}`).join("\n");
    const started = performance.now();
    const result = parseStrictFrontmatter(`---\nname: demo\ndescription: d\n${keys}\n---\n`);
    expect(result.ok).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
    const duplicate = `---\nname: demo\ndescription: d\n${keys}\nk0: again\n---\n`;
    expect(parseStrictFrontmatter(duplicate)).toEqual({ ok: false, refusal: "duplicate_key" });
  });

  it("keeps __proto__ as data without touching the prototype", () => {
    const result = parseStrictFrontmatter(md("__proto__: {polluted: true}\n"));
    expect(result.ok).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
