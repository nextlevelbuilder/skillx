import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeD1 } from "../releases/fake-d1";
import { claimLease, currentLease } from "~/lib/leaderboard/recompute-lease";

const batch = vi.fn();
vi.mock("~/lib/leaderboard/recompute-all-skills", () => ({
  recomputeBatch: (...args: unknown[]) => batch(...args),
  getRecomputeProgress: async () => null,
}));
vi.mock("~/lib/db", () => ({ getDb: () => ({}) }));

const { action } = await import("~/routes/api.admin.recompute");

let d1: D1Database;
const call = (query = "all=true") =>
  action({
    request: new Request(`https://skillx.test/api/admin/recompute?${query}`, { method: "POST", headers: { "X-Admin-Secret": "s" } }),
    context: { cloudflare: { env: { ADMIN_SECRET: "s", DB: d1, KV: {} } } },
    params: {},
  } as never) as Promise<Response>;

const done = { processed: 10, total: 10, nextOffset: null, state: {} };

beforeEach(() => {
  d1 = new FakeD1() as unknown as D1Database;
  batch.mockReset();
});

describe("POST /api/admin/recompute lease", () => {
  it("refuses an overlapping run with 409 and never touches the checkpoint", async () => {
    await claimLease(d1, "other-run");
    const res = await call();
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("recompute_in_progress");
    expect(batch).not.toHaveBeenCalled();
  });

  it("runs, then frees the lease", async () => {
    batch.mockResolvedValue(done);
    const res = await call();
    expect(res.status).toBe(200);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(await currentLease(d1)).toBeNull();
  });

  it("frees the lease when a batch throws", async () => {
    batch.mockRejectedValue(new Error("db down"));
    expect((await call("batch=5")).status).toBe(500);
    expect(await currentLease(d1)).toBeNull();
  });

  it("stops writing once another run takes the lease over", async () => {
    batch.mockImplementationOnce(async () => {
      // Simulate the lease going stale and another run claiming it mid-request.
      await d1.prepare("UPDATE admin_job_leases SET run_id = 'thief'").run();
      return { ...done, nextOffset: 10 };
    });
    const res = await call();
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("recompute_superseded");
    expect(batch).toHaveBeenCalledTimes(1);
    expect((await currentLease(d1))?.runId).toBe("thief");
  });
});
