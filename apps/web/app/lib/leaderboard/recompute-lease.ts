/**
 * Single-row D1 lease that keeps two bulk recompute runs from sharing the KV
 * checkpoint. D1 writes are atomic, so the conditional upsert below is a real
 * compare-and-set, unlike a KV read-check-write.
 *
 * A run claims the `recompute` row when it is absent or its heartbeat is older
 * than `LEASE_STALE_MS`, refreshes the heartbeat before every batch, and stops
 * as soon as a refresh no longer matches its `runId` (another run took over a
 * lease it let go stale). A client running many requests (run-recompute.sh)
 * passes one `X-Recompute-Run` id for all of them, so the lease covers the whole
 * script run rather than one request. The id is not a secret (GET shows it): any
 * admin caller presenting it joins that run, which is how an interrupted script
 * resumes. The admin secret is the access control. The threshold only has to exceed one batch, because
 * every batch refreshes the heartbeat.
 */

export const RECOMPUTE_JOB = "recompute";
export const LEASE_STALE_MS = 120_000;

export interface LeaseHolder {
  runId: string;
  heartbeatAt: number;
}

/**
 * True when `runId` now holds the lease: the row was absent, stale, or already
 * `runId`'s (a script run re-claims its own lease on every request).
 */
export async function claimLease(db: D1Database, runId: string, now = Date.now()): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO admin_job_leases (job, run_id, heartbeat_at) VALUES (?1, ?2, ?3)
       ON CONFLICT(job) DO UPDATE SET run_id = excluded.run_id, heartbeat_at = excluded.heartbeat_at
       WHERE admin_job_leases.heartbeat_at < ?4 OR admin_job_leases.run_id = excluded.run_id`,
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

/** The current holder, for the 409 body and `GET /api/admin/recompute`. */
export async function currentLease(db: D1Database): Promise<LeaseHolder | null> {
  const row = await db
    .prepare(`SELECT run_id, heartbeat_at FROM admin_job_leases WHERE job = ?1`)
    .bind(RECOMPUTE_JOB)
    .first<{ run_id: string; heartbeat_at: number }>();
  return row ? { runId: row.run_id, heartbeatAt: row.heartbeat_at } : null;
}

/** A client-chosen run id: 8–64 characters of letters, digits and dashes. */
const RUN_ID = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Claims the lease for one POST, or answers the refusal: 409 while another run
 * holds it, 503 when the lease table is missing (migration 0025 not applied).
 */
export async function claimForRequest(
  db: D1Database,
  runHeader: string | null,
): Promise<{ runId: string; keepBetweenRequests: boolean } | Response> {
  if (runHeader !== null && !RUN_ID.test(runHeader)) {
    return Response.json(
      { error: "invalid_run_id", message: "X-Recompute-Run must be 8-64 letters, digits or dashes (a UUID works)." },
      { status: 400 },
    );
  }
  const keepBetweenRequests = runHeader !== null;
  const runId = keepBetweenRequests ? (runHeader as string) : crypto.randomUUID();
  let claimed: boolean;
  try {
    claimed = await claimLease(db, runId);
  } catch (error) {
    console.error("Recompute lease claim failed:", error);
    return Response.json(
      {
        error: "recompute_lease_unavailable",
        message: "Could not claim the recompute lease. Apply migration 0025_admin_job_leases to this D1 database, then retry.",
      },
      { status: 503 },
    );
  }
  if (claimed) return { runId, keepBetweenRequests };
  const holder = await currentLease(db).catch(() => null);
  return Response.json(
    {
      error: "recompute_in_progress",
      message: "Another recompute run holds the lease. Wait for it, or check GET /api/admin/recompute.",
      lastHeartbeatAt: holder ? new Date(holder.heartbeatAt).toISOString() : null,
    },
    { status: 409 },
  );
}
