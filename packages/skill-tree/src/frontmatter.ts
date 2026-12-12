/**
 * Strict SKILL.md frontmatter, shared by the web registry (MCP Skills
 * extension) and the `skillx` CLI so both apply exactly one rule set.
 *
 * The block is the text between a first line `---` and the next `---` line,
 * after a UTF-8 BOM is dropped and the CR of each CRLF is removed (the same
 * fence rule as `skillFileExposure`). It is accepted only when it renders as
 * JSON without changing: a YAML 1.2 core-schema mapping with string keys and
 * plain values. Refused: YAML errors and warnings, any explicit tag (including
 * `!!str`, `!!set`, `!!omap`), anchors and aliases, duplicate keys, non-string
 * keys, non-finite numbers and integers outside the safe range.
 *
 * Cost is bounded before parsing: a block above `FRONTMATTER_LIMITS` is
 * refused unparsed, and duplicate keys are found with one `Set` per mapping
 * (the parser's own `uniqueKeys` check is quadratic in the number of keys).
 */
import { isAlias, isCollection, isMap, isPair, isScalar, parseDocument, visit } from "yaml";

export const FRONTMATTER_LIMITS = { maxBytes: 64 * 1024, maxLines: 1000 } as const;

export type FrontmatterRefusal =
  | "missing"
  | "unclosed"
  | "too_large"
  | "yaml_error"
  | "not_mapping"
  | "tag"
  | "alias"
  | "duplicate_key"
  | "non_string_key"
  | "unsafe_value";

export type StrictFrontmatter =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; refusal: FrontmatterRefusal };

const refuse = (refusal: FrontmatterRefusal): StrictFrontmatter => ({ ok: false, refusal });
const isFence = (line: string) => line.replace(/[ \t]+$/, "") === "---";

/**
 * The frontmatter block of a SKILL.md, scanning no further than the limits
 * allow (a huge file without a closing fence costs at most the limits).
 */
export function frontmatterBlock(text: string): { ok: true; block: string } | { ok: false; refusal: "missing" | "unclosed" | "too_large" } {
  const source = text.startsWith("﻿") ? text.slice(1) : text;
  const lines: string[] = [];
  let chars = 0;
  let start = 0;
  for (let index = 0; ; index++) {
    const newline = source.indexOf("\n", start);
    const end = newline < 0 ? source.length : newline;
    let line = source.slice(start, end);
    if (newline >= 0 && line.endsWith("\r")) line = line.slice(0, -1);
    if (index === 0) {
      if (!isFence(line)) return { ok: false, refusal: "missing" };
    } else if (isFence(line)) {
      const block = lines.join("\n");
      if (new TextEncoder().encode(block).byteLength > FRONTMATTER_LIMITS.maxBytes) return { ok: false, refusal: "too_large" };
      return { ok: true, block };
    } else {
      lines.push(line);
      chars += line.length + 1;
      // A UTF-16 unit is at least one UTF-8 byte, so more units than the byte cap is already too large.
      if (lines.length > FRONTMATTER_LIMITS.maxLines || chars > FRONTMATTER_LIMITS.maxBytes + 1) return { ok: false, refusal: "too_large" };
    }
    if (newline < 0) return { ok: false, refusal: "unclosed" };
    start = newline + 1;
  }
}

const isPlainValue = (value: unknown) =>
  value === null || typeof value === "string" || typeof value === "boolean" ||
  (typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));

/** The first refusal the parsed tree earns, or null when it renders as JSON unchanged. */
function treeRefusal(doc: ReturnType<typeof parseDocument>): FrontmatterRefusal | null {
  let refusal: FrontmatterRefusal | null = null;
  const keysOf = new WeakMap<object, Set<string>>();
  visit(doc, (_key, node, path) => {
    if (isAlias(node)) refusal = "alias";
    else if (isScalar(node) || isCollection(node)) {
      if (node.anchor) refusal = "alias";
      else if (node.tag) refusal = "tag";
      else if (isScalar(node) && !isPlainValue(node.value)) refusal = "unsafe_value";
    } else if (isPair(node)) {
      if (!(isScalar(node.key) && typeof node.key.value === "string")) refusal = "non_string_key";
      else {
        const map = path[path.length - 1] as object;
        const seen = keysOf.get(map) ?? new Set<string>();
        if (seen.has(node.key.value)) refusal = "duplicate_key";
        seen.add(node.key.value);
        keysOf.set(map, seen);
      }
    }
    return refusal === null ? undefined : visit.BREAK;
  });
  return refusal;
}

/** Parses a whole SKILL.md's frontmatter under the strict rules above. */
export function parseStrictFrontmatter(text: string): StrictFrontmatter {
  const found = frontmatterBlock(text);
  if (!found.ok) return refuse(found.refusal);
  const doc = parseDocument(found.block, { version: "1.2", schema: "core", uniqueKeys: false, merge: false });
  if (doc.errors.length > 0 || doc.warnings.length > 0) return refuse("yaml_error");
  if (!isMap(doc.contents)) return refuse("not_mapping");
  const refusal = treeRefusal(doc);
  if (refusal !== null) return refuse(refusal);
  let data: unknown;
  try {
    data = doc.toJS({ maxAliasCount: 0 });
  } catch {
    return refuse("alias");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) return refuse("not_mapping");
  return { ok: true, data: data as Record<string, unknown> };
}
