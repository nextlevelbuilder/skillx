/**
 * FTS5 (Full-Text Search) module for keyword-based search.
 * Uses SQLite FTS5 virtual table with weighted BM25 ranking (name 10x, desc 5x, content 1x).
 * Supports pre-filtering by category/is_paid and OR-based prefix matching.
 *
 * NOTE: D1 FTS5 does not support parenthesized OR groups combined with implicit AND
 * (e.g. "(a OR b) c" silently fails). We use OR-joined prefix terms instead.
 * Semantic matching (abbreviations, synonyms) is handled by vector search.
 */

export interface FTS5Result {
  skill_id: string;
  bm25_score: number;
  rank: number;
}

export interface FTS5Filters {
  category?: string;
  is_paid?: boolean;
}

/** Most terms one query contributes; longer queries are cut, not refused. */
const MAX_TERMS = 16;

/**
 * Converts a user query to an FTS5 MATCH string of OR-joined terms, or `""` when
 * nothing searchable is left (an empty MATCH is itself an FTS5 syntax error).
 *
 * - Letters, combining marks and digits in any script are kept, after NFC, so Vietnamese,
 *   Japanese or Korean queries reach FTS instead of being stripped to nothing.
 * - Punctuation inside a word is a separator, not something to delete: the
 *   `unicode61` tokenizer indexes `end-to-end` as `end to end` and `node.js` as
 *   `node js`, so such a word becomes the phrase `"end to end"` instead of the
 *   never-matching `endtoend*`; the phrase keeps a prefix on its last word.
 * - Terms are lowercased, which also defuses the uppercase-only FTS5 operators
 *   `AND`, `OR`, `NOT` and `NEAR`; they become ordinary words.
 * - Single-character ASCII terms (`a*` matches nearly everything) and duplicates
 *   are dropped.
 *
 * Examples: `"ui ux"` → `ui* OR ux*`; `"playwright end-to-end testing"` →
 * `playwright* OR "end to end"* OR testing*`.
 */
export function toFts5Query(query: string): string {
  const terms = new Set<string>();
  // NFC keeps a decomposed `kiểm` one word; only ASCII is lowercased (enough to defuse
  // the operators, and `İ`.toLowerCase() would split into `i` + a combining dot).
  const normalized = query.normalize('NFC').replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  for (const word of normalized.split(/\s+/)) {
    const parts = word.split(/[^\p{L}\p{M}\p{N}_]+/u).filter(Boolean);
    if (parts.length === 0) continue;
    if (parts.length > 1) {
      terms.add(`"${parts.join(' ')}"*`);
    } else if (!/^[a-z0-9_]$/.test(parts[0])) {
      terms.add(`${parts[0]}*`);
    }
    if (terms.size >= MAX_TERMS) break;
  }
  return [...terms].join(' OR ');
}

/**
 * Search skills using FTS5 full-text search with weighted BM25 ranking.
 * Supports optional category/is_paid pre-filters and prefix matching.
 *
 * @param db - D1 Database instance
 * @param query - Search query string
 * @param limit - Maximum number of results to return (default: 20)
 * @param filters - Optional category and is_paid filters pushed to SQL WHERE
 * @returns Array of FTS5 search results with BM25 scores
 */
export async function fts5Search(
  db: D1Database,
  query: string,
  limit = 20,
  filters?: FTS5Filters
): Promise<FTS5Result[]> {
  // Only letters, digits, spaces and the quotes toFts5Query adds reach MATCH, so no
  // FTS5 syntax from the user's words can get through.
  const matchQuery = toFts5Query(query);
  if (!matchQuery) {
    return [];
  }

  try {

    // Build dynamic SQL with optional pre-filters
    let sql = `
      SELECT s.id as skill_id, bm25(skills_fts, 10.0, 5.0, 1.0) as bm25_score
      FROM skills_fts
      JOIN skills s ON skills_fts.rowid = s.rowid
      WHERE skills_fts MATCH ?1
    `;
    const params: (string | number)[] = [matchQuery];
    let paramIdx = 2;

    if (filters?.category) {
      sql += ` AND s.category = ?${paramIdx}`;
      params.push(filters.category);
      paramIdx++;
    }

    if (filters?.is_paid !== undefined) {
      sql += ` AND s.is_paid = ?${paramIdx}`;
      params.push(filters.is_paid ? 1 : 0);
      paramIdx++;
    }

    sql += ` ORDER BY bm25(skills_fts, 10.0, 5.0, 1.0) LIMIT ?${paramIdx}`;
    params.push(limit);

    const stmt = db.prepare(sql);
    const results = await stmt
      .bind(...params)
      .all<{ skill_id: string; bm25_score: number }>();

    return (results.results || []).map((r, i) => ({
      skill_id: r.skill_id,
      bm25_score: r.bm25_score,
      rank: i + 1,
    }));
  } catch (error) {
    console.error('FTS5 search error:', error);
    return [];
  }
}
