import { describe, expect, it } from "vitest";
import { FakeD1 } from "../releases/fake-d1";
import { claimLease, currentLease, LEASE_STALE_MS, releaseLease, renewLease } from "~/lib/leaderboard/recompute-lease";

const d1 = () => new FakeD1() as unknown as D1Database;

describe("recompute lease", () => {
  it("lets only one run hold a fresh lease", async () => {
    const db = d1();
    expect(await claimLease(db, "a", 1_000_000)).toBe(true);
    expect(await claimLease(db, "b", 1_000_001)).toBe(false);
    expect((await currentLease(db))?.runId).toBe("a");
  });

  it("hands a stale lease to the next run and fences the old holder out", async () => {
    const db = d1();
    await claimLease(db, "a", 1_000_000);
    const later = 1_000_000 + LEASE_STALE_MS + 1;
    expect(await claimLease(db, "b", later)).toBe(true);
    expect(await renewLease(db, "a", later + 1)).toBe(false);
    expect(await renewLease(db, "b", later + 1)).toBe(true);
  });

  it("a renewed lease stays held", async () => {
    const db = d1();
    await claimLease(db, "a", 1_000_000);
    await renewLease(db, "a", 1_000_000 + LEASE_STALE_MS);
    expect(await claimLease(db, "b", 1_000_000 + LEASE_STALE_MS + 1)).toBe(false);
  });

  it("release frees only the caller's own lease", async () => {
    const db = d1();
    await claimLease(db, "a", 1_000_000);
    await releaseLease(db, "b");
    expect((await currentLease(db))?.runId).toBe("a");
    await releaseLease(db, "a");
    expect(await currentLease(db)).toBeNull();
    expect(await claimLease(db, "b", 1_000_001)).toBe(true);
  });
});
