/**
 * Single-row D1 lease that keeps two bulk recompute runs from sharing the KV
 * checkpoint. D1 writes are atomic, so the conditional upsert below is a real
 * compare-and-set, unlike a KV read-check-write.
 *
 * A run claims the `recompute` row when it is absent or its heartbeat is older
 * than `LEASE_STALE_MS`, refreshes the heartbeat before every batch, and stops
 * as soon as a refresh no longer matches its `runId` (another run took over a
 * lease it let go stale). The threshold only has to exceed one batch, because
 * every batch refreshes the heartbeat.
 */

export const RECOMPUTE_JOB = "recompute";
export const LEASE_STALE_MS = 120_000;

export interface LeaseHolder {
  runId: string;
  heartbeatAt: number;
}

/** True when `runId` now holds the lease. */
export async function claimLease(db: D1Database, runId: string, now = Date.now()): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO admin_job_leases (job, run_id, heartbeat_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(job) DO UPDATE SET run_id = excluded.run_id, heartbeat_at = excluded.heartbeat_at
       WHERE admin_job_leases.heartbeat_at < ?4`,
    )
    .bind(RECOMPUTE_JOB, runId, now, now - LEASE_STALE_MS)
    .run();
  return result.meta.changes === 1;
}

/** Refreshes the heartbeat; false means the lease now belongs to another run. */
export async function renewLease(db: D1Database, runId: string, now = Date.now()): Promise<boolean> {
  const result = await db
    .prepare(`UPDATE admin_job_leases SET heartbeat_at = ?1 WHERE job = ?2 AND run_id = ?3`)
    .bind(now, RECOMPUTE_JOB, runId)
    .run();
  return result.meta.changes === 1;
}

/** Frees the lease if `runId` still holds it; a superseded run never frees another's. */
export async function releaseLease(db: D1Database, runId: string): Promise<void> {
  await db.prepare(`DELETE FROM admin_job_leases WHERE job = ?1 AND run_id = ?2`).bind(RECOMPUTE_JOB, runId).run();
}

/** The current holder, for the 409 body and the progress endpoint. */
export async function currentLease(db: D1Database): Promise<LeaseHolder | null> {
  const row = await db
    .prepare(`SELECT run_id, heartbeat_at FROM admin_job_leases WHERE job = ?1`)
    .bind(RECOMPUTE_JOB)
    .first<{ run_id: string; heartbeat_at: number }>();
  return row ? { runId: row.run_id, heartbeatAt: row.heartbeat_at } : null;
}
