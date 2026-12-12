/**
 * Writers' view of a publisher's compatibility declaration: the column value
 * for `skills.compatibility_json` and `package_releases.compatibility_json`.
 *
 * Parsing and validation live in `@skillx/contracts` (`declared.ts`), next to
 * the validator the readers use, so a stored value always reads back as the
 * same declaration and an invalid one is stored as NULL (`unknown`). Nothing
 * is inferred from content.
 */
import {
  MAX_DECLARATION_FRONTMATTER_BYTES,
  compatibilityColumn,
  declarationFromFrontmatter,
  declarationFromPackageManifest,
} from "@skillx/contracts";

/** The package manifest inside a release tree; its `compatible` is what the installer enforces. */
export const PACKAGE_MANIFEST_PATH = "skillx.json";
const SKILL_FILE = "SKILL.md";

/** Column value for a listing, from its stored (sanitized) SKILL.md content. */
export function listingCompatibilityJson(content: string | null | undefined): string | null {
  return content ? compatibilityColumn(declarationFromFrontmatter(content)) : null;
}

/**
 * Bytes of a release SKILL.md decoded for its frontmatter: enough for the
 * largest block the reader accepts plus its delimiters, at up to 4 bytes per
 * character. A larger file is never decoded whole.
 */
const SKILL_HEAD_BYTES = (MAX_DECLARATION_FRONTMATTER_BYTES + 64) * 4;

function skillHead(bytes: Uint8Array | undefined): string | null {
  if (bytes === undefined) return null;
  try {
    // `stream` keeps a character cut at the end of the head from failing the decode.
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, SKILL_HEAD_BYTES), { stream: true });
  } catch {
    return null;
  }
}

function utf8(bytes: Uint8Array | undefined): string | null {
  if (bytes === undefined) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * Column value for a release, from its tree. `skillx.json` `compatible` comes
 * first; when the manifest has no such key, the root SKILL.md frontmatter is
 * read. The first source that declares decides, even when its value is invalid
 * (stored as NULL rather than falling through to another source).
 */
export function releaseCompatibilityJson(contents: ReadonlyMap<string, Uint8Array>): string | null {
  if (contents.has(PACKAGE_MANIFEST_PATH)) {
    const text = utf8(contents.get(PACKAGE_MANIFEST_PATH));
    if (text === null) return null;
    const manifest = declarationFromPackageManifest(text);
    if (manifest.present) return compatibilityColumn(manifest);
  }
  const skill = skillHead(contents.get(SKILL_FILE));
  return skill === null ? null : compatibilityColumn(declarationFromFrontmatter(skill));
}
