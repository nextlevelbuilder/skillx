/**
 * Reading a publisher's compatibility declaration from what they published.
 *
 * Only an explicit declaration counts; nothing is inferred from content. Every
 * value goes through `validateCompatibilityDeclaration`, the same validator the
 * readers use, and an invalid or ambiguous declaration yields `null` (stored as
 * SQL NULL, read as `unknown`), never a partial map.
 *
 * Sources:
 * - SKILL.md frontmatter: key `compatible` or its alias `compatibility`;
 * - `skillx.json` (the package manifest): key `compatible`, the field the
 *   installer already enforces.
 *
 * Frontmatter is publisher-sized input read on publish, import and anonymous
 * lazy sync, so it is read in bounded time: a block over
 * `MAX_DECLARATION_FRONTMATTER_BYTES` is refused unparsed, YAML duplicate-key
 * checking (quadratic in the number of keys) is off and done here for the two
 * declaration keys only, and only the declaration node is converted, so an
 * alias elsewhere in the frontmatter cannot affect it while an alias inside it
 * is refused. A declaration must also meet the write-path bounds in
 * `./declared-limits`.
 */

import { isAlias, isMap, isScalar, parseDocument, visit } from "yaml";
import type { Document, Node, Pair } from "yaml";
import { frontmatterBlock } from "../frontmatter";
import { isPlainObject } from "../validation";
import { MAX_DECLARATION_FRONTMATTER_BYTES, withinDeclarationBounds } from "./declared-limits";
import type { CompatibilityDeclarationMap } from "./types";
import { validateCompatibilityDeclaration } from "./validate";

/** Frontmatter keys that declare compatibility. Both at once is ambiguous and yields `null`. */
export const FRONTMATTER_COMPATIBILITY_KEYS = ["compatible", "compatibility"] as const;

/**
 * The outcome of reading one source. `present` says the source carries a
 * declaration key at all, so a caller with several sources stops at the first
 * one that declares, even when its value is invalid (`declaration: null`).
 */
export interface DeclaredCompatibility {
  present: boolean;
  declaration: CompatibilityDeclarationMap | null;
}

const ABSENT: DeclaredCompatibility = { present: false, declaration: null };
const INVALID: DeclaredCompatibility = { present: true, declaration: null };

/**
 * Validates one declared value: the shared shape check plus the write-path
 * bounds. An empty map declares nothing and counts as `null`.
 */
export function validDeclaration(value: unknown): CompatibilityDeclarationMap | null {
  let plain: unknown;
  try {
    // A JSON round-trip keeps exactly what the column will store and drops non-JSON values.
    plain = JSON.parse(JSON.stringify(value) ?? "null");
  } catch {
    return null;
  }
  if (!isPlainObject(plain) || Object.keys(plain).length === 0) return null;
  if (!validateCompatibilityDeclaration(plain).valid || !withinDeclarationBounds(plain)) return null;
  return plain as CompatibilityDeclarationMap;
}

/** Characters of the file read when looking for the frontmatter: the block cap plus its delimiter lines. */
const FRONTMATTER_SCAN_CHARS = MAX_DECLARATION_FRONTMATTER_BYTES + 16;

/**
 * The frontmatter block within the cap: the block, `"oversize"` when the file
 * opens a frontmatter that does not close within the cap, or `null` for none.
 * Only the head of the file is read, whatever its size.
 */
function boundedFrontmatter(raw: string): string | "oversize" | null {
  // Line endings do not count towards the cap: a CRLF file reads like its LF twin.
  const truncated = raw.length > FRONTMATTER_SCAN_CHARS * 2;
  const markdown = raw.slice(0, FRONTMATTER_SCAN_CHARS * 2).replace(/\r\n/g, "\n");
  if (!truncated && markdown.length <= FRONTMATTER_SCAN_CHARS) return frontmatterBlock(markdown);
  // Drop the cut-off last line, so a longer line is never mistaken for the closing `---`.
  const head = markdown.slice(0, markdown.lastIndexOf("\n", FRONTMATTER_SCAN_CHARS) + 1);
  const block = frontmatterBlock(head);
  if (block !== null) return block;
  const text = head.replace(/^\uFEFF/, "");
  const opens = text.slice(0, text.indexOf("\n")).trimEnd() === "---";
  return opens ? "oversize" : null;
}

function keyName(key: unknown): string {
  if (!isScalar(key)) return "";
  return typeof key.source === "string" ? key.source : String(key.value);
}

function hasAlias(node: Node): boolean {
  if (isAlias(node)) return true;
  let found = false;
  visit(node, {
    Alias() {
      found = true;
      return visit.BREAK;
    },
  });
  return found;
}

/** The single declaration pair, `"ambiguous"` when there are several, or `null` for none. */
function declarationPair(doc: Document): Pair | "ambiguous" | null {
  if (!isMap(doc.contents)) return null;
  const keys: readonly string[] = FRONTMATTER_COMPATIBILITY_KEYS;
  const pairs = (doc.contents.items as Pair[]).filter((pair) => keys.includes(keyName(pair.key)));
  if (pairs.length > 1) return "ambiguous";
  return pairs[0] ?? null;
}

/** The declaration in a Markdown file's YAML frontmatter (`compatible` or `compatibility`). */
export function declarationFromFrontmatter(markdown: string): DeclaredCompatibility {
  const block = boundedFrontmatter(markdown);
  if (block === null) return ABSENT;
  if (block === "oversize" || new TextEncoder().encode(block).length > MAX_DECLARATION_FRONTMATTER_BYTES) return INVALID;
  const doc = parseDocument(block, { version: "1.2", uniqueKeys: false });
  if (doc.errors.length > 0) return ABSENT;
  const pair = declarationPair(doc);
  if (pair === null) return ABSENT;
  if (pair === "ambiguous") return INVALID;
  const node = pair.value as Node | null;
  if (node === null || hasAlias(node)) return INVALID;
  try {
    return { present: true, declaration: validDeclaration(node.toJS(doc)) };
  } catch {
    return INVALID;
  }
}

/** The `compatible` declaration of a `skillx.json` package manifest. An unreadable manifest is `null`. */
export function declarationFromPackageManifest(json: string): DeclaredCompatibility {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return INVALID;
  }
  if (!isPlainObject(parsed)) return INVALID;
  if (!("compatible" in parsed)) return ABSENT;
  return { present: true, declaration: validDeclaration(parsed.compatible) };
}

/** The column value for a declaration: its JSON, or `null` for none. Deterministic for the same input. */
export function compatibilityColumn(read: DeclaredCompatibility): string | null {
  return read.declaration === null ? null : JSON.stringify(read.declaration);
}
