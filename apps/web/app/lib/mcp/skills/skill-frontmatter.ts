/**
 * SKILL.md frontmatter as the Skills extension needs it: the YAML block
 * rendered verbatim as a JSON object, with `name` and `description` present.
 *
 * Parsing is the strict shared parser of `@skillx/skill-tree` (also used by
 * the CLI): a block above 64 KiB or 1,000 lines, YAML errors or warnings,
 * duplicate keys, anchors, aliases, any explicit tag, non-string keys,
 * non-finite numbers and unsafe integers are refused, because the extension
 * requires the entry's frontmatter to be identical to the file's and a host
 * compares them field by field.
 */

import { parseStrictFrontmatter } from "@skillx/skill-tree";
import { SKILL_NAME_PATTERN } from "./skill-uri";

export interface SkillFrontmatter {
  name: string;
  description: string;
  [key: string]: unknown;
}

/** Agent Skills `description` limit. */
const MAX_DESCRIPTION_LENGTH = 1024;

/**
 * The frontmatter of a SKILL.md, or null when it is absent, unparseable,
 * not faithfully representable as JSON, or lacks a valid `name` and a
 * non-empty `description`.
 */
export function parseSkillFrontmatter(text: string): SkillFrontmatter | null {
  const parsed = parseStrictFrontmatter(text);
  if (!parsed.ok) return null;
  const record = parsed.data;
  if (typeof record.name !== "string" || !SKILL_NAME_PATTERN.test(record.name)) return null;
  if (typeof record.description !== "string" || record.description.trim().length === 0) return null;
  if (record.description.length > MAX_DESCRIPTION_LENGTH) return null;
  return record as SkillFrontmatter;
}
