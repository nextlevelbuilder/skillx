/** Discover names only. A release must still be resolved and verified before use. */
export async function searchReleasePackages(db: D1Database, query: string, limit: number): Promise<string[]> {
  if (query.length > 256) return [];
  const term = query.trim().toLowerCase().replace(/\s+/g, "-");
  if (!term) return [];

  // Keyword clients turn slug punctuation into spaces. Preserve literal
  // matching for callers that supply an exact canonical name.
  const name = /\s/.test(query.trim())
    ? "replace(replace(p.name, '_', '-'), '.', '-')"
    : "p.name";

  // Seek by package and digest. A state-only index can rescan all published releases per match.
  // EXISTS keeps the page bound on distinct packages, even across channels.
  // As in release-access, quarantine follows the tree digest across packages.
  const { results } = await db
    .prepare(
      `SELECT p.name FROM packages p JOIN publishers pub ON pub.id = p.publisher_id
        WHERE p.visibility = 'public' AND p.deleted_at IS NULL AND p.kind = 'skill' AND pub.state = 'active'
          AND instr(${name}, ?) > 0
          AND EXISTS (
            SELECT 1 FROM package_releases r INDEXED BY idx_package_releases_version
             WHERE r.package_id = p.id AND r.release_state = 'published'
               AND r.release_digest IS NOT NULL AND r.signed_manifest_key IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM package_releases q INDEXED BY idx_package_releases_digest
                                WHERE q.release_digest = r.release_digest AND q.release_state = 'quarantined')
          )
        ORDER BY (p.name = ? OR substr(${name}, instr(p.name, '/') + 1) = ?) DESC, p.name
        LIMIT ?`,
    )
    .bind(term, term, term, limit)
    .all<{ name: string }>();
  return results.map(({ name }) => name);
}
