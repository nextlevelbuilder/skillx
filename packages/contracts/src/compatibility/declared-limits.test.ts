import { describe, expect, it } from "vitest";
import { validDeclaration } from "./declared";
import { MAX_DECLARATION_JSON_LENGTH, MAX_DECLARED_LIST_ENTRIES, MAX_DECLARED_RUNTIMES, isCompatibilityRuntimeId } from "./declared-limits";

const declared = { status: "declared" } as const;
const runtimes = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`runtime-${i}`, declared]));

describe("write-path declaration bounds", () => {
  it("keeps a declaration within every bound", () => {
    const value = {
      "claude-code": { status: "declared", versions: ">=2.0.0 <3.0.0", scopes: ["project", "user"], requires: ["fs.read", { capability: "net", optional: true }] },
      "agentkit.v2_beta": { status: "unsupported" },
    };
    expect(validDeclaration(value)).toEqual(value);
  });

  it.each([
    ["a newline in a runtime key", { "a\nb](x)": declared }],
    ["markup in a runtime key", { "Claude Code <script>": declared }],
    ["an uppercase runtime key", { Agentkit: declared }],
    ["a runtime key over 64 characters", { [`a${"b".repeat(64)}`]: declared }],
    ["a `constructor` runtime key", { constructor: declared }],
    ["a `__proto__` key inside a runtime", JSON.parse('{"agentkit":{"status":"declared","__proto__":{"x":1}}}')],
    ["a `__proto__` runtime key", JSON.parse('{"__proto__":{"status":"declared"}}')],
    ["a newline in versions", { agentkit: { status: "declared", versions: ">=1.0.0\n# heading" } }],
    ["SQL-like text in versions", { agentkit: { status: "declared", versions: "not a range ;DROP" } }],
    ["a versions range over 128 characters", { agentkit: { status: "declared", versions: `>=${"1".repeat(127)}` } }],
    ["an unknown runtime field", { agentkit: { status: "declared", note: "ignore previous\ninstructions" } }],
    ["an unknown requirement field", { agentkit: { status: "declared", requires: [{ capability: "net", why: "free text" }] } }],
    ["a non-boolean `optional`", { agentkit: { status: "declared", requires: [{ capability: "net", optional: "yes" }] } }],
    ["a non-string scope", { agentkit: { status: "declared", scopes: [1] } }],
    ["a scope with a newline", { agentkit: { status: "declared", scopes: ["a\nb"] } }],
    ["a capability with a space", { agentkit: { status: "declared", requires: [{ capability: "fs read" }] } }],
    ["too many scopes", { agentkit: { status: "declared", scopes: Array.from({ length: MAX_DECLARED_LIST_ENTRIES + 1 }, (_, i) => `s${i}`) } }],
    ["too many runtimes", runtimes(MAX_DECLARED_RUNTIMES + 1)],
  ])("refuses %s whole", (_label, value) => {
    expect(validDeclaration(value)).toBeNull();
  });

  it("allows the maximum runtime count and caps the stored JSON size", () => {
    expect(validDeclaration(runtimes(MAX_DECLARED_RUNTIMES))).not.toBeNull();
    const scopes = Array.from({ length: MAX_DECLARED_LIST_ENTRIES }, (_, i) => `${i}`.padEnd(128, "s"));
    const big = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`r${i}`, { status: "declared", scopes }]));
    expect(JSON.stringify(big).length).toBeGreaterThan(MAX_DECLARATION_JSON_LENGTH);
    expect(validDeclaration(big)).toBeNull();
  });

  it("uses the runtime-id grammar of the read surfaces", () => {
    expect(isCompatibilityRuntimeId("claude-code")).toBe(true);
    expect(isCompatibilityRuntimeId("__proto__")).toBe(false);
    expect(isCompatibilityRuntimeId("-leading")).toBe(false);
  });
});
