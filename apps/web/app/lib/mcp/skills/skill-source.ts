/**
 * Which registry releases the MCP Skills extension serves, and their entries.
 *
 * A served skill is one immutable release of a `skill` package, resolved by
 * version through the same access module as the public release API
 * (`resolveReleaseByVersion`, anonymous viewer): unknown, private, deleted and
 * draft answer `not_found`; a quarantined tree `release_quarantined`; a
 * suspended or revoked publisher `publisher_revoked`; a yanked version
 * `release_yanked`. On top of that the release must have a root `SKILL.md`
 * whose frontmatter is valid and faithfully renderable, and stay within the
 * extension's per-skill limits and this server's per-file read cap. Every
 * method (`skills/list`, `skills/get`, `resources/list`, `resources/read`)
 * goes through `loadServedSkill`, so each one enforces the same policy on its
 * own.
 *
 * Digests and sizes come from the signed release manifest (`readManifest`),
 * never from a recomputation of something else; `resources/read` checks the
 * R2 bytes against them before serving.
 */

import { readManifest, storageError } from "~/lib/releases/release-read";
import { resolveReleaseByVersion, parsePackageIdentity, parseReleaseVersion } from "~/lib/releases/release-access";
import type { ReadableRelease } from "~/lib/releases/release-access";
import { ReleaseHttpError } from "~/lib/releases/release-http";
import { blobKey } from "~/lib/releases/r2-create-only";
import type { ReleaseFile, SkillxReleaseManifest } from "@skillx/contracts";
import { parseSkillFrontmatter, type SkillFrontmatter } from "./skill-frontmatter";
import { SKILL_FILE, skillFileUri, skillUri, type SkillAddress } from "./skill-uri";

/** Extension limits a conforming host must accept; this server serves nothing larger. */
export const MAX_SKILL_RESOURCES = 512;
export const MAX_SKILL_BYTES = 16 * 1024 * 1024;
/** Server policy: one `resources/read` returns at most this many bytes, so a listed skill is always readable. */
export const MAX_SKILL_FILE_BYTES = 4 * 1024 * 1024;
/**
 * Server policy: the SKILL.md itself is at most 1 MiB. Every listing and
 * lookup reads and parses it, so this bounds the memory and CPU one release
 * can cost a `skills/list` page (its frontmatter is further capped at 64 KiB
 * and 1,000 lines by the shared parser).
 */
export const MAX_SKILL_MD_BYTES = 1024 * 1024;

export interface ServedSkill {
  address: SkillAddress;
  release: ReadableRelease;
  manifest: SkillxReleaseManifest;
  frontmatter: SkillFrontmatter;
  skillMd: Uint8Array;
}

export type SkillRefusal = "not_found" | "release_quarantined" | "publisher_revoked" | "release_yanked" | "not_a_skill";

export class SkillUnavailable extends Error {
  constructor(readonly code: SkillRefusal) {
    super(code);
  }
}

const REFUSALS = new Set<string>(["not_found", "release_quarantined", "publisher_revoked", "release_yanked"]);

/** One blob of the release, checked against its manifest entry (size and SHA-256). */
export async function readVerifiedBlob(bucket: R2Bucket, entry: ReleaseFile): Promise<Uint8Array> {
  const object = await bucket.get(blobKey(entry.sha256));
  if (object === null) throw storageError(`blob ${entry.sha256} is missing`, "mcp skill read");
  if (object.size !== entry.size) {
    void object.body.cancel().catch(() => undefined);
    throw storageError(`blob ${entry.sha256} has ${object.size} bytes, manifest says ${entry.size}`, "mcp skill read");
  }
  const bytes = new Uint8Array(await object.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
  if (hex !== entry.sha256) throw storageError(`blob ${entry.sha256} does not match its digest`, "mcp skill read");
  return bytes;
}

/** Whether a manifest fits the extension limits and this server's read cap. */
function withinLimits(manifest: SkillxReleaseManifest): boolean {
  if (manifest.files.length > MAX_SKILL_RESOURCES) return false;
  let total = 0;
  for (const file of manifest.files) {
    if (file.size > MAX_SKILL_FILE_BYTES) return false;
    total += file.size;
  }
  return total <= MAX_SKILL_BYTES;
}

/**
 * Loads the skill a `(package, version)` pair serves, or throws
 * `SkillUnavailable` with the refusal code. `expectedName`, when given, must
 * equal the frontmatter `name` (the URI's final skill-path segment).
 * Storage inconsistencies stay `ReleaseHttpError` 500s: an internal error,
 * never a refusal.
 */
export async function loadServedSkill(env: Env, identity: string, version: string, expectedName?: string): Promise<ServedSkill> {
  let release: ReadableRelease;
  try {
    // Malformed names and versions (400 from the release API's own parsers) answer like unknown ones.
    const slash = identity.indexOf("/");
    parsePackageIdentity(identity.slice(0, Math.max(slash, 0)), slash < 0 ? undefined : identity.slice(slash + 1));
    parseReleaseVersion(version);
    // Always the anonymous viewer: no credential ever widens what the Skills extension serves.
    release = await resolveReleaseByVersion(env.DB, identity, version, null);
  } catch (error) {
    if (error instanceof ReleaseHttpError && error.status < 500) {
      throw new SkillUnavailable(REFUSALS.has(error.code) ? (error.code as SkillRefusal) : "not_found");
    }
    throw error;
  }
  const manifest = await readManifest(env.R2, release, "mcp skill read");
  if (manifest.kind !== "skill" || !withinLimits(manifest)) throw new SkillUnavailable("not_a_skill");
  const entry = manifest.files.find((file) => file.path === SKILL_FILE);
  if (entry === undefined || entry.size > MAX_SKILL_MD_BYTES) throw new SkillUnavailable("not_a_skill");
  const skillMd = await readVerifiedBlob(env.R2, entry);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(skillMd);
  } catch {
    throw new SkillUnavailable("not_a_skill");
  }
  const frontmatter = parseSkillFrontmatter(text);
  if (frontmatter === null) throw new SkillUnavailable("not_a_skill");
  if (expectedName !== undefined && frontmatter.name !== expectedName) throw new SkillUnavailable("not_found");
  return { address: { identity: release.identity, version: release.version, name: frontmatter.name }, release, manifest, frontmatter, skillMd };
}

/**
 * Vendor `_meta` key for the release facts. The `io.modelcontextprotocol.skills/`
 * prefix is reserved for keys the extension defines, so SkillX uses its own.
 */
export const RELEASE_META_KEY = "sh.skillx/release";

/** The extension's `Skill` entry: verbatim frontmatter and the complete manifest from the signed release. */
export function skillEntry(skill: ServedSkill) {
  return {
    uri: skillUri(skill.address),
    frontmatter: skill.frontmatter,
    resources: skill.manifest.files.map((file) => ({
      uri: skillFileUri(skill.address, file.path),
      digest: `sha256:${file.sha256}`,
      size: file.size,
    })),
    _meta: {
      [RELEASE_META_KEY]: {
        package: skill.release.identity,
        version: skill.release.version,
        releaseDigest: skill.release.releaseDigest,
        state: skill.release.state,
        publisher: skill.manifest.publisher,
        sourceProvenance: skill.manifest.sourceProvenance,
        declaredScripts: skill.manifest.declaredScripts,
      },
    },
  };
}
