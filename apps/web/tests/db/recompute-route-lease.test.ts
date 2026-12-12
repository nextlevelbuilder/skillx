import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeD1 } from "../releases/fake-d1";
import { claimLease, currentLease } from "~/lib/leaderboard/recompute-lease";

const batch = vi.fn();
vi.mock("~/lib/leaderboard/recompute-all-skills", () => ({
  recomputeBatch: (...args: unknown[]) => batch(...args),
  getRecomputeProgress: async () => null,
}));
vi.mock("~/lib/db", () => ({ getDb: () => ({}) }));

const { action, loader } = await import("~/routes/api.admin.recompute");

let d1: D1Database;
const call = (query = "all=true", run?: string) =>
  action({
    request: new Request(`https://skillx.test/api/admin/recompute?${query}`, {
      method: "POST",
      headers: { "X-Admin-Secret": "s", ...(run ? { "X-Recompute-Run": run } : {}) },
    }),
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

  it("keeps a script run's lease between its requests and refuses a second copy", async () => {
    batch.mockResolvedValue({ ...done, nextOffset: 10 });
    expect((await call("batch=10", "run-aaaaaaaa")).status).toBe(200);
    expect((await currentLease(d1))?.runId).toBe("run-aaaaaaaa");
    expect((await call("batch=10", "run-bbbbbbbb")).status).toBe(409);
    expect((await call("batch=10")).status).toBe(409);
    batch.mockResolvedValue(done);
    expect((await call("batch=10", "run-aaaaaaaa")).status).toBe(200);
    expect(await currentLease(d1)).toBeNull();
  });

  it("answers JSON 503 when the lease table is missing", async () => {
    await d1.prepare("DROP TABLE admin_job_leases").run();
    const res = await call();
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("recompute_lease_unavailable");
    expect(batch).not.toHaveBeenCalled();
  });

  it("keeps a successful answer when releasing the lease fails", async () => {
    batch.mockImplementationOnce(async () => {
      await d1.prepare("DROP TABLE admin_job_leases").run();
      return done;
    });
    expect((await call("batch=5")).status).toBe(200);
  });

  it("GET reports the lease holder", async () => {
    await claimLease(d1, "holder-run");
    const res = (await loader({
      request: new Request("https://skillx.test/api/admin/recompute", { headers: { "X-Admin-Secret": "s" } }),
      context: { cloudflare: { env: { ADMIN_SECRET: "s", DB: d1, KV: {} } } },
      params: {},
    } as never)) as Response;
    expect(((await res.json()) as { lease: { runId: string } }).lease.runId).toBe("holder-run");
  });

  it("refuses a malformed run id with 400", async () => {
    expect((await call("batch=5", "bad id!")).status).toBe(400);
    expect(batch).not.toHaveBeenCalled();
  });
});
