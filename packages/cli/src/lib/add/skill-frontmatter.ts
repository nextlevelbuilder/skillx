import { isInstallAlias } from '@skillx/contracts';
import { parseStrictFrontmatter, type FrontmatterRefusal } from '@skillx/skill-tree';

/**
 * SKILL.md front matter, read as data only, through the strict parser shared
 * with the registry (`@skillx/skill-tree`): the block between a first line
 * `---` and the next `---` line (a UTF-8 BOM and CRLF are tolerated), at most
 * 64 KiB and 1,000 lines, parsed as YAML 1.2 core. No engine is ever picked
 * from the fence: `---js`, `---javascript` or `---coffee` is not a fence, so
 * such a file has no front matter and is skipped, never run. A tag, an anchor
 * or alias, a duplicate key, a parser warning or any value that is not plain
 * JSON data rejects the block.
 *
 * The skill's `name` becomes its installed directory, so it must already be a
 * valid install alias; it is never rewritten, so two names never merge. Names
 * starting with `ak-` or `ak:` belong to AgentKit and are refused.
 */

export type Frontmatter = { ok: true; name: string; description: string } | { ok: false; reason: string };

const fail = (reason: string): Frontmatter => ({ ok: false, reason });

const REASONS: Record<FrontmatterRefusal, string> = {
  missing: 'SKILL.md has no front matter (the first line must be ---)',
  unclosed: 'SKILL.md front matter is not closed by a --- line',
  too_large: 'SKILL.md front matter is larger than 64 KiB or 1,000 lines',
  yaml_error: 'SKILL.md front matter is not plain YAML',
  not_mapping: 'SKILL.md front matter is not a mapping',
  tag: 'SKILL.md front matter uses YAML tags',
  alias: 'SKILL.md front matter uses YAML anchors or aliases',
  duplicate_key: 'SKILL.md front matter repeats a key',
  non_string_key: 'SKILL.md front matter has a key that is not a string',
  unsafe_value: 'SKILL.md front matter has a number JSON cannot hold exactly',
};

/** True for names AgentKit reserves for its kit skills, in any case. */
export const isReservedSkillName = (name: string) => /^ak[-:]/i.test(name);

export function readFrontmatter(bytes: Uint8Array): Frontmatter {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return fail('SKILL.md is not valid UTF-8');
  }
  const parsed = parseStrictFrontmatter(text);
  if (!parsed.ok) return fail(REASONS[parsed.refusal]);
  const { name, description } = parsed.data;
  if (typeof name !== 'string' || name.trim() === '') return fail('SKILL.md front matter needs a non-empty name');
  if (typeof description !== 'string' || description.trim() === '') return fail('SKILL.md front matter needs a non-empty description');
  if (isReservedSkillName(name)) return fail(`'${name}' is reserved: ak- and ak: names belong to AgentKit`);
  if (!isInstallAlias(name)) return fail(`'${name}' is not a valid skill directory name (lowercase letters, digits, '.', '_' and '-')`);
  return { ok: true, name, description: description.trim() };
}
