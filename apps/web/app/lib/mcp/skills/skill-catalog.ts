/**
 * The anonymous Skills catalog: one entry per discoverable skill package.
 *
 * Discoverable means what public discovery shows anywhere else: a `public`
 * (never `unlisted` or `private`), not deleted `skill` package of an `active`
 * publisher. Its entry is the highest SemVer `published` release on the
 * default `stable` channel whose tree is not quarantined anywhere
 * (docs/release-resolution-policy.md, "latest on channel"). The chosen
 * version is then loaded through `loadServedSkill`, so the listing applies
 * the same access rules as `skills/get` and `resources/read`; a package
 * whose newest release cannot be served as a skill is left out.
 *
 * Order is stable (package name, bytewise), and the cursor is the last
 * package name of the page, so a page boundary never shifts when another
 * package changes. A page holds at most `SKILLS_PAGE_SIZE` packages and can
 * hold fewer entries; clients follow `nextCursor` until it is absent.
 */

import { newestVersion } from "@skillx/contracts";
import { loadServedSkill, SkillUnavailable, type ServedSkill } from "./skill-source";

export const SKILLS_PAGE_SIZE = 20;
const MAX_CURSOR_LENGTH = 512;

export class InvalidCursor extends Error {}

const encodeCursor = (after: string) => btoa(JSON.stringify({ v: 1, after })).replace(/=+$/, "");

function decodeCursor(cursor: unknown): string | null {
  if (cursor === undefined || cursor === null) return null;
  if (typeof cursor !== "string" || cursor.length > MAX_CURSOR_LENGTH) throw new InvalidCursor();
  try {
    const parsed = JSON.parse(atob(cursor)) as { v?: unknown; after?: unknown };
    if (parsed.v === 1 && typeof parsed.after === "string" && parsed.after.length > 0) return parsed.after;
  } catch {
    // fall through
  }
  throw new InvalidCursor();
}

interface CandidateRow {
  name: string;
  version: string | null;
}

/**
 * One page of discoverable packages and the versions of their eligible
 * releases. The page is bounded on packages first (LIMIT on the package
 * subquery), so a package with many releases never pushes others off a page.
 */
async function candidatePage(db: D1Database, after: string | null): Promise<{ packages: Map<string, string[]>; more: boolean }> {
  const { results } = await db
    .prepare(
      `SELECT p.name, r.version
         FROM (SELECT p.id, p.name FROM packages p JOIN publishers pub ON pub.id = p.publisher_id
                WHERE p.visibility = 'public' AND p.deleted_at IS NULL AND p.kind = 'skill' AND pub.state = 'active'
                  AND p.name > ?
                ORDER BY p.name LIMIT ?) p
         LEFT JOIN package_releases r
           ON r.package_id = p.id AND r.release_state = 'published' AND r.channel = 'stable'
          AND r.release_digest IS NOT NULL AND r.signed_manifest_key IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM package_releases q
                           WHERE q.release_digest = r.release_digest AND q.release_state = 'quarantined')
        ORDER BY p.name`,
    )
    .bind(after ?? "", SKILLS_PAGE_SIZE + 1)
    .all<CandidateRow>();
  const packages = new Map<string, string[]>();
  for (const row of results) {
    const versions = packages.get(row.name) ?? [];
    if (row.version !== null) versions.push(row.version);
    packages.set(row.name, versions);
  }
  const more = packages.size > SKILLS_PAGE_SIZE;
  if (more) packages.delete([...packages.keys()].at(-1)!);
  return { packages, more };
}

export interface SkillPage {
  skills: ServedSkill[];
  nextCursor?: string;
}

/** At most this many skills of a page are loaded at once, bounding the page's peak memory. */
export const LIST_LOAD_CONCURRENCY = 4;

/** Maps `items` through `run` with at most `limit` calls in flight, keeping input order. */
async function mapBounded<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * One page of the catalog. A skill that cannot be served (refused, too large,
 * bad frontmatter) or fails to load for a storage reason is left out, so one
 * bad release never takes down its page or the pages after it.
 */
export async function listSkillPage(env: Env, cursor: unknown): Promise<SkillPage> {
  const after = decodeCursor(cursor);
  const { packages, more } = await candidatePage(env.DB, after);
  const loaded = await mapBounded([...packages], LIST_LOAD_CONCURRENCY, async ([name, versions]) => {
    const version = newestVersion(versions);
    if (version === null) return null;
    try {
      return await loadServedSkill(env, name, version);
    } catch (error) {
      if (!(error instanceof SkillUnavailable)) console.error("[mcp] skills/list skipped a package:", error instanceof Error ? error.message : String(error));
      return null;
    }
  });
  const skills = loaded.filter((skill): skill is ServedSkill => skill !== null);
  const last = [...packages.keys()].at(-1);
  return { skills, ...(more && last !== undefined ? { nextCursor: encodeCursor(last) } : {}) };
}
