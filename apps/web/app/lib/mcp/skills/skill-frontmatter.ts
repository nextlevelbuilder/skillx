/**
 * SKILL.md frontmatter as the Skills extension needs it: the YAML block
 * rendered verbatim as a JSON object, with `name` and `description` present.
 *
 * The block is the text between a first line `---` and the next `---` line
 * (after a UTF-8 BOM and CRLF are normalized, the same fence rule as
 * `@skillx/skill-tree` exposure). Anything that cannot be rendered as JSON
 * without changing it (YAML errors, duplicate keys, aliases or anchors,
 * custom tags, non-finite numbers, non-string keys) is refused: the
 * extension requires the entry's frontmatter to be identical to the file's,
 * and a host compares them field by field.
 */

import { isAlias, isCollection, isMap, isPair, isScalar, parseDocument, visit } from "yaml";
import { SKILL_NAME_PATTERN } from "./skill-uri";

export interface SkillFrontmatter {
  name: string;
  description: string;
  [key: string]: unknown;
}

/** Agent Skills `description` limit. */
const MAX_DESCRIPTION_LENGTH = 1024;

const isFence = (line: string) => line.replace(/[ \t]+$/, "") === "---";

function frontmatterBlock(text: string): string | null {
  const lines = (text.startsWith("﻿") ? text.slice(1) : text).replace(/\r\n/g, "\n").split("\n");
  if (!isFence(lines[0] ?? "")) return null;
  for (let i = 1; i < lines.length; i++) {
    if (isFence(lines[i]!)) return lines.slice(1, i).join("\n");
  }
  return null;
}

/** True when the parsed tree uses YAML features that have no faithful JSON rendering. */
function hasUnsafeNodes(doc: ReturnType<typeof parseDocument>): boolean {
  let unsafe = false;
  visit(doc, (_key, node) => {
    if (isAlias(node)) unsafe = true;
    else if (isScalar(node) || isCollection(node)) {
      if (node.anchor) unsafe = true;
      if (node.tag && !node.tag.startsWith("tag:yaml.org,2002:")) unsafe = true;
      if (isScalar(node) && typeof node.value === "number" && !Number.isFinite(node.value)) unsafe = true;
      if (isScalar(node) && typeof node.value !== "string" && typeof node.value !== "number" && typeof node.value !== "boolean" && node.value !== null) unsafe = true;
    } else if (isPair(node) && !(isScalar(node.key) && typeof node.key.value === "string")) {
      unsafe = true;
    }
    return unsafe ? visit.BREAK : undefined;
  });
  return unsafe;
}

/**
 * The frontmatter of a SKILL.md, or null when it is absent, unparseable,
 * not faithfully representable as JSON, or lacks a valid `name` and a
 * non-empty `description`.
 */
export function parseSkillFrontmatter(text: string): SkillFrontmatter | null {
  const block = frontmatterBlock(text);
  if (block === null) return null;
  const doc = parseDocument(block, { version: "1.2", schema: "core", uniqueKeys: true, merge: false });
  if (doc.errors.length > 0 || !isMap(doc.contents) || hasUnsafeNodes(doc)) return null;
  let value: unknown;
  try {
    value = doc.toJS({ maxAliasCount: 0 });
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string" || !SKILL_NAME_PATTERN.test(record.name)) return null;
  if (typeof record.description !== "string" || record.description.trim().length === 0) return null;
  if (record.description.length > MAX_DESCRIPTION_LENGTH) return null;
  return record as SkillFrontmatter;
}
