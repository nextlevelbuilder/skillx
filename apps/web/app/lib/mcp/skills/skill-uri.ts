/**
 * `skill://` URIs of registry releases served through the MCP Skills extension.
 *
 *   skill://<handle>/<slug>/<version>/<name>/<file path>
 *
 * `<handle>/<slug>` is the package `@handle/slug`, `<version>` pins one
 * immutable release (a version never receives different bytes), and `<name>`
 * is the SKILL.md frontmatter `name`, which the extension requires as the
 * final segment of the skill path. The release tree root maps to that skill
 * root, so `SKILL.md` and every supporting file keep their tree paths.
 *
 * Every path segment is percent-encoded with `encodeURIComponent`; a URI is
 * accepted only in exactly that canonical spelling, so two spellings can never
 * name the same file (no `%41` aliases, no `..`, no empty segments).
 *
 * Spec: https://github.com/modelcontextprotocol/ext-skills/blob/main/specification/beta/skills.mdx#resource-mapping
 */

import { validatePath } from "@skillx/skill-tree";

export const SKILL_SCHEME = "skill://";
export const SKILL_FILE = "SKILL.md";

/** Agent Skills `name`: lowercase letters, digits and single hyphens, at most 64 characters. */
export const SKILL_NAME_PATTERN = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface SkillAddress {
  /** `@handle/slug` */
  identity: string;
  version: string;
  name: string;
}

export interface SkillFileAddress extends SkillAddress {
  /** Tree path of the file inside the release, e.g. `SKILL.md` or `references/guide.md`. */
  path: string;
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** The skill root (no trailing slash). */
export function skillRootUri({ identity, version, name }: SkillAddress): string {
  const [handle, slug] = identity.slice(1).split("/");
  return `${SKILL_SCHEME}${encodeURIComponent(handle!)}/${encodeURIComponent(slug!)}/${encodeURIComponent(version)}/${encodeURIComponent(name)}`;
}

export function skillFileUri(address: SkillAddress, path: string): string {
  return `${skillRootUri(address)}/${encodePath(path)}`;
}

export const skillUri = (address: SkillAddress) => skillFileUri(address, SKILL_FILE);

/**
 * Parses a file URI of this server. Anything that is not a canonical
 * `skill://handle/slug/version/name/path` with a valid tree path is null,
 * which callers answer exactly like an unknown skill.
 */
export function parseSkillFileUri(uri: unknown): SkillFileAddress | null {
  if (typeof uri !== "string" || !uri.startsWith(SKILL_SCHEME) || uri.length > 2048) return null;
  const segments = uri.slice(SKILL_SCHEME.length).split("/");
  if (segments.length < 5) return null;
  let decoded: string[];
  try {
    decoded = segments.map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
  const [handle, slug, version, name, ...rest] = decoded as [string, string, string, string, ...string[]];
  if (!handle || !slug || !version || !SKILL_NAME_PATTERN.test(name)) return null;
  const path = rest.join("/");
  if (validatePath(path) !== null) return null;
  const address = { identity: `@${handle}/${slug}`, version, name, path };
  // Only the canonical spelling names a file.
  return skillFileUri(address, path) === uri ? address : null;
}

/** Parses the URI of a skill's `SKILL.md` (what `skills/get` takes). */
export function parseSkillUri(uri: unknown): SkillAddress | null {
  const address = parseSkillFileUri(uri);
  if (address === null || address.path !== SKILL_FILE) return null;
  const { path: _path, ...skill } = address;
  return skill;
}
