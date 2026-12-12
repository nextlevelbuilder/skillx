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
 */

import { isMap, parseDocument } from "yaml";
import { frontmatterBlock } from "../frontmatter";
import { isPlainObject } from "../validation";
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

/** Validates one declared value. An empty map declares nothing and counts as `null`. */
export function validDeclaration(value: unknown): CompatibilityDeclarationMap | null {
  let plain: unknown;
  try {
    // A JSON round-trip keeps exactly what the column will store and drops non-JSON values.
    plain = JSON.parse(JSON.stringify(value) ?? "null");
  } catch {
    return null;
  }
  if (!isPlainObject(plain) || Object.keys(plain).length === 0) return null;
  return validateCompatibilityDeclaration(plain).valid ? (plain as CompatibilityDeclarationMap) : null;
}

/** The declaration in a Markdown file's YAML frontmatter (`compatible` or `compatibility`). */
export function declarationFromFrontmatter(markdown: string): DeclaredCompatibility {
  const block = frontmatterBlock(markdown);
  if (block === null) return ABSENT;
  const doc = parseDocument(block, { version: "1.2" });
  if (doc.errors.length > 0 || !isMap(doc.contents)) return ABSENT;
  const keys = FRONTMATTER_COMPATIBILITY_KEYS.filter((key) => doc.has(key));
  if (keys.length === 0) return ABSENT;
  if (keys.length > 1) return INVALID;
  try {
    return { present: true, declaration: validDeclaration(doc.toJS()[keys[0]!]) };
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
