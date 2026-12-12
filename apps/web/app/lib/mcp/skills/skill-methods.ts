/**
 * Skills extension and Resources methods of the 2026-07-28 surface:
 * `skills/list`, `skills/get`, `resources/list`, `resources/read`.
 *
 * Every caller is the anonymous viewer: no method here reads a session, API
 * key or bearer token, so a credential can never widen what is served and a
 * listing never varies by caller. Caching hints follow from that: answers
 * about `public` packages are `cacheScope: "public"`; a direct read of an
 * `unlisted` package (readable by URI, never listed) is `"private"` with
 * `ttlMs: 0`, matching the release read API, which never lets an unlisted
 * answer sit in a shared cache.
 *
 * Refusals: an unknown, private, deleted or draft skill, a URI not in the
 * canonical form, and a file not in the manifest are all `-32602` with
 * `data.code: "not_found"`, the same body whether or not something exists.
 * Publicly known states keep the release API's codes in `data.code`
 * (`release_quarantined`, `publisher_revoked`, `release_yanked`), and a
 * release that is not a servable skill is `not_a_skill`.
 *
 * Spec: https://github.com/modelcontextprotocol/ext-skills/blob/main/specification/beta/skills.mdx
 */

import { RPC } from "../protocol";
import type { CacheHint } from "../modern-protocol";
import { InvalidCursor, listSkillPage } from "./skill-catalog";
import { loadServedSkill, readVerifiedBlob, SkillUnavailable, skillEntry, type ServedSkill } from "./skill-source";
import { parseSkillFileUri, parseSkillUri, skillFileUri, skillUri, SKILL_FILE } from "./skill-uri";

/** Immutable bytes, but yank, quarantine and visibility can change: a short freshness hint. */
const SKILL_TTL_MS = 300_000;
const PUBLIC: CacheHint = { ttlMs: SKILL_TTL_MS, cacheScope: "public" };
const NO_SHARED_CACHE: CacheHint = { ttlMs: 0, cacheScope: "private" };

export type MethodOutcome =
  | { result: Record<string, unknown>; cache: CacheHint }
  | { error: { code: number; message: string; data?: unknown } };

const unavailable = (code: string): MethodOutcome => ({
  error: { code: RPC.invalidParams, message: code === "not_found" ? "Unknown skill or resource" : "Skill not served", data: { code } },
});

const cacheFor = (skill: ServedSkill): CacheHint => (skill.release.visibility === "public" ? PUBLIC : NO_SHARED_CACHE);

/** Runs a lookup, turning a refusal into its `-32602` answer; storage and internal errors propagate. */
async function guarded(run: () => Promise<MethodOutcome>): Promise<MethodOutcome> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof SkillUnavailable) return unavailable(error.code);
    if (error instanceof InvalidCursor) return { error: { code: RPC.invalidParams, message: "Invalid cursor" } };
    throw error;
  }
}

const params = (raw: unknown): Record<string, unknown> =>
  typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};

export function skillsList(env: Env, raw: unknown): Promise<MethodOutcome> {
  return guarded(async () => {
    const page = await listSkillPage(env, params(raw).cursor);
    const result = { skills: page.skills.map(skillEntry), ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };
    return { result, cache: PUBLIC };
  });
}

export function skillsGet(env: Env, raw: unknown): Promise<MethodOutcome> {
  return guarded(async () => {
    const address = parseSkillUri(params(raw).uri);
    if (address === null) return unavailable("not_found");
    const skill = await loadServedSkill(env, address.identity, address.version, address.name);
    return { result: { skill: skillEntry(skill) }, cache: cacheFor(skill) };
  });
}

/** `resources/list`: the `SKILL.md` resource of each listed skill, on the same pages as `skills/list`. */
export function resourcesList(env: Env, raw: unknown): Promise<MethodOutcome> {
  return guarded(async () => {
    const page = await listSkillPage(env, params(raw).cursor);
    const resources = page.skills.map((skill) => ({
      uri: skillUri(skill.address),
      name: skill.frontmatter.name,
      description: skill.frontmatter.description,
      mimeType: "text/markdown",
      size: skill.skillMd.byteLength,
    }));
    return { result: { resources, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) }, cache: PUBLIC };
  });
}

const TEXT_TYPES: Record<string, string> = {
  md: "text/markdown",
  txt: "text/plain",
  json: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
  py: "text/x-python",
  sh: "text/x-shellscript",
  js: "text/javascript",
  ts: "text/x-typescript",
  html: "text/html",
  csv: "text/csv",
};

function mimeTypeOf(path: string, text: boolean): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
  return TEXT_TYPES[ext] ?? (text ? "text/plain" : "application/octet-stream");
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/**
 * `resources/read` of one file of a served skill. The file must be in the
 * release's signed manifest; its bytes are checked against the manifest's
 * size and SHA-256 before they are returned. Valid UTF-8 is returned as
 * `text`, anything else as base64 `blob`. Reading is transport, not
 * activation: nothing here runs, installs or approves a skill.
 */
export function resourcesRead(env: Env, raw: unknown): Promise<MethodOutcome> {
  return guarded(async () => {
    const address = parseSkillFileUri(params(raw).uri);
    if (address === null) return unavailable("not_found");
    const skill = await loadServedSkill(env, address.identity, address.version, address.name);
    const entry = skill.manifest.files.find((file) => file.path === address.path);
    if (entry === undefined) return unavailable("not_found");
    const bytes = address.path === SKILL_FILE ? skill.skillMd : await readVerifiedBlob(env.R2, entry);
    const uri = skillFileUri(skill.address, entry.path);
    let text: string | null = null;
    try {
      // `ignoreBOM` keeps a leading BOM in the text, so the UTF-8 of `text` is exactly the manifest's bytes.
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      text = null;
    }
    const content = text !== null
      ? { uri, mimeType: mimeTypeOf(entry.path, true), text }
      : { uri, mimeType: mimeTypeOf(entry.path, false), blob: toBase64(bytes) };
    return { result: { contents: [content] }, cache: cacheFor(skill) };
  });
}
