/**
 * Admin endpoint: bulk recompute leaderboard scores with checkpoint/resume.
 * Auth: X-Admin-Secret header only (no query param to avoid log leakage).
 *
 * GET  /api/admin/recompute              — check progress
 * POST /api/admin/recompute              — run one batch (default 100)
 * POST /api/admin/recompute  batch=200   — custom batch size, clamped to 1..500
 *                                          (RECOMPUTE_BATCH_LIMIT in lib/admin/batch-limit.ts)
 * POST /api/admin/recompute  offset=500  — start from specific offset
 * POST /api/admin/recompute  resume=true — resume from last checkpoint
 * POST /api/admin/recompute  all=true    — run all batches until done, at most
 *                                          MAX_BATCHES_PER_REQUEST (50) per request
 *
 * Every POST holds the D1 recompute lease while it runs; an overlapping POST gets
 * 409 `recompute_in_progress` instead of sharing the KV checkpoint. A client that
 * sends many requests passes the same `X-Recompute-Run: <id>` header on each: the
 * lease then stays held between its requests until the run completes or goes stale.
 */

import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { getDb } from "~/lib/db";
import {
  recomputeBatch,
  getRecomputeProgress,
} from "~/lib/leaderboard/recompute-all-skills";
import { parseBatchSize } from "~/lib/admin/batch-limit";
import { claimForRequest, currentLease, releaseLease, renewLease } from "~/lib/leaderboard/recompute-lease";

/** Max batches per `all=true` request to avoid Worker CPU timeout */
const MAX_BATCHES_PER_REQUEST = 50;

function verifyAdmin(request: Request, env: Record<string, string>): boolean {
  const secret = request.headers.get("X-Admin-Secret");
  return !!secret && secret === env.ADMIN_SECRET;
}

/** Non-negative integer, for `offset` only. Batch size is bounded separately. */
function parseIntSafe(value: string | null, fallback: number): number {
  if (value == null) return fallback;
  const n = parseInt(value, 10);
  return Number.isNaN(n) || n < 0 ? fallback : n;
}

/** GET — check current recompute progress */
export async function loader({ request, context }: LoaderFunctionArgs) {
  const env = context.cloudflare.env as Record<string, string>;
  if (!verifyAdmin(request, env)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const kv = (context.cloudflare.env as Record<string, unknown>).KV as KVNamespace;
  const progress = await getRecomputeProgress(kv);
  let lease: { runId: string; lastHeartbeatAt: string } | null = null;
  try {
    const holder = await currentLease(context.cloudflare.env.DB as D1Database);
    if (holder) lease = { runId: holder.runId, lastHeartbeatAt: new Date(holder.heartbeatAt).toISOString() };
  } catch (error) {
    console.error("Recompute lease read failed:", error);
  }

  return Response.json({
    status: progress ? progress.status : "idle",
    progress,
    lease,
  });
}

/** POST — run recompute batch(es) */
export async function action({ request, context }: ActionFunctionArgs) {
  const env = context.cloudflare.env as Record<string, unknown>;
  if (!verifyAdmin(request, env as Record<string, string>)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(request.url);
  const batchSize = parseBatchSize(url.searchParams.get("batch"));
  const offsetParam = url.searchParams.get("offset");
  const resume = url.searchParams.get("resume") === "true";
  const runAll = url.searchParams.get("all") === "true";

  const d1 = env.DB as D1Database;
  const db = getDb(d1);
  const kv = env.KV as KVNamespace;

  const claim = await claimForRequest(d1, request.headers.get("X-Recompute-Run"));
  if (claim instanceof Response) return claim;
  const { runId, keepBetweenRequests } = claim;

  let finished = true;
  try {
    if (runAll) {
      let totalProcessed = 0;
      let batchCount = 0;
      const startOffset = offsetParam != null ? parseIntSafe(offsetParam, 0) : null;

      let result = await recomputeBatch(db, kv, {
        batchSize,
        offset: startOffset ?? undefined,
        resume: startOffset == null ? resume : false,
      });
      totalProcessed += result.processed;
      batchCount++;

      // Loop with max-iterations guard to avoid Worker timeout
      let superseded = false;
      while (result.nextOffset !== null && batchCount < MAX_BATCHES_PER_REQUEST) {
        // Fence: a run that lost its lease must not write the checkpoint again.
        if (!(await renewLease(d1, runId))) {
          superseded = true;
          break;
        }
        result = await recomputeBatch(db, kv, {
          batchSize,
          offset: result.nextOffset,
        });
        totalProcessed += result.processed;
        batchCount++;
      }

      if (superseded) {
        return Response.json(
          { error: "recompute_superseded", message: "Another run took over the lease; this run stopped.", totalProcessed, batches: batchCount },
          { status: 409 },
        );
      }

      finished = result.nextOffset === null;
      const hitLimit = batchCount >= MAX_BATCHES_PER_REQUEST && result.nextOffset !== null;

      return Response.json({
        message: hitLimit
          ? `Paused after ${MAX_BATCHES_PER_REQUEST} batches. Call again with resume=true to continue.`
          : "Recompute complete",
        totalProcessed,
        totalSkills: result.total,
        batches: batchCount,
        nextOffset: result.nextOffset,
        state: result.state,
      });
    }

    // Single batch mode
    const result = await recomputeBatch(db, kv, {
      batchSize,
      offset: offsetParam != null ? parseIntSafe(offsetParam, 0) : undefined,
      resume,
    });
    finished = result.nextOffset === null;

    return Response.json({
      message:
        result.nextOffset === null
          ? "Recompute complete"
          : `Batch done. Next offset: ${result.nextOffset}`,
      processed: result.processed,
      total: result.total,
      nextOffset: result.nextOffset,
      state: result.state,
    });
  } catch (error) {
    console.error("Recompute error:", error);
    return Response.json(
      {
        error: "Recompute failed",
        details: error instanceof Error ? error.message : "Unknown error",
      },
      { status: 500 },
    );
  } finally {
    // A multi-request run keeps its lease until its last batch; staleness frees it if it dies.
    if (!keepBetweenRequests || finished) {
      try {
        await releaseLease(d1, runId);
      } catch (error) {
        console.error("Recompute lease release failed (it expires after 2 minutes):", error);
      }
    }
  }
}
