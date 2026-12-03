import { describe, expect, it } from "vitest";
import { decideEligibility, listingRepo, thresholdsFromEnv } from "~/lib/trust/reputation-eligibility";
import type { EligibilityInput } from "~/lib/trust/reputation-eligibility";

const T = thresholdsFromEnv({ SKILLX_TRUST_MIN_COMPOSITE_BP: "6000", SKILLX_TRUST_MIN_RATINGS: "5", SKILLX_TRUST_MIN_INSTALLS: "100", SKILLX_TRUST_MIN_PRIOR_RELEASES: "0" });
const base: EligibilityInput = {
  manifest: { publisher: { handle: "p", verifiedBy: "github" }, sourceProvenance: { repo: "https://github.com/p/r", commit: "a".repeat(40), path: "skills/x" } },
  publisherState: "active",
  listing: { compositeScore: 0.71, ratingCount: 12, installCount: 500, riskLabel: "safe" },
  priorPublishedReleases: 0,
};

describe("decideEligibility", () => {
  it("is eligible when every configured threshold clears", () => {
    expect(decideEligibility(base, T)).toEqual({ eligible: true, publisherVerified: true, compositeScoreBp: 7100, reasonCodes: ["reputation.eligible"] });
  });
  it("is never eligible without a calibrated composite threshold", () => {
    const r = decideEligibility(base, thresholdsFromEnv({}));
    expect(r.eligible).toBe(false);
    expect(r.reasonCodes).toContain("reputation.thresholds_unconfigured");
  });
  it("requires a verified active publisher even with a top score", () => {
    expect(decideEligibility({ ...base, publisherState: "revoked" }, T)).toMatchObject({ eligible: false, publisherVerified: false });
    const unverified = { ...base, manifest: { ...base.manifest, publisher: { handle: "p", verifiedBy: "none" as const } } };
    expect(decideEligibility(unverified, T).reasonCodes).toContain("reputation.publisher_unverified");
  });
  it("reports every failed signal", () => {
    const r = decideEligibility({ ...base, listing: { compositeScore: 0.2, ratingCount: 1, installCount: 3, riskLabel: "caution" }, priorPublishedReleases: 0 }, { ...T, minPriorReleases: 1 });
    expect(r.reasonCodes).toEqual([
      "reputation.below_composite_threshold",
      "reputation.insufficient_installs",
      "reputation.insufficient_ratings",
      "reputation.insufficient_release_history",
      "reputation.listing_flagged",
    ]);
  });
  it("is not eligible without a listing for the exact source", () => {
    expect(decideEligibility({ ...base, listing: null }, T).reasonCodes).toEqual(["reputation.no_listing_signal"]);
  });
  it("ignores malformed thresholds", () => {
    expect(thresholdsFromEnv({ SKILLX_TRUST_MIN_COMPOSITE_BP: "60%" }).minCompositeBp).toBeNull();
    expect(thresholdsFromEnv({ SKILLX_TRUST_MIN_COMPOSITE_BP: "10001" }).minCompositeBp).toBeNull();
  });
});

describe("listingRepo", () => {
  it("normalizes GitHub URLs to the listing key", () => {
    expect(listingRepo("https://github.com/Owner/Repo.git")).toBe("owner/repo");
    expect(listingRepo("https://gitlab.com/o/r")).toBeNull();
  });
});
