/**
 * Planning half of the declared-compatibility backfill: which `skills` rows need a new
 * `compatibility_json`, as SQL. Kept free of I/O so it can be tested against a real database.
 *
 * The column value comes from `computeColumn(content)`, the same function the web writers use, so a
 * backfilled row is byte-identical to one written on create/sync. Nothing is inferred from content:
 * a row without a valid declaration is set to NULL (unknown).
 */

import { sqlString } from './identity-remediation.mjs';

/** Rows that can declare, or that hold a value to recompute. Both declaration keys contain "compatib". */
export const CANDIDATE_FILTER = "(content LIKE '%compatib%' OR compatibility_json IS NOT NULL)";

/** wrangler renders SQL NULL as the string "null" in `--json` output. */
export function storedValue(value) {
  return value === null || value === undefined || value === 'null' || value === 'NULL' ? null : String(value);
}

/**
 * Plan one page of rows (`{ id, content, compatibility_json }`).
 * Returns the rows that declare, and the changes (with their previous value, for the backup).
 */
export function planPage(rows, computeColumn) {
  let declared = 0;
  const changes = [];
  for (const row of rows) {
    const next = computeColumn(storedValue(row.content));
    if (next !== null) declared++;
    const before = storedValue(row.compatibility_json);
    if (before !== next) changes.push({ id: String(row.id), before, after: next });
  }
  return { declared, changes };
}

/** One UPDATE per change. `updated_at` is left alone: a backfill is not a content change. */
export function updateStatements(changes) {
  return changes.map(
    (change) => `UPDATE skills SET compatibility_json = ${sqlString(change.after)} WHERE id = ${sqlString(change.id)};`,
  );
}

/** The keyset-paginated candidate query after `afterId` (exclusive). */
export function pageQuery(afterId, limit) {
  const after = afterId === null ? '' : `id > ${sqlString(afterId)} AND `;
  return `SELECT id, content, compatibility_json FROM skills WHERE ${after}${CANDIDATE_FILTER} ORDER BY id LIMIT ${Number(limit)};`;
}
