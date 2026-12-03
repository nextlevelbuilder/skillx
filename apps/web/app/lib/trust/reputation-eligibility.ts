/**
 * Reputation eligibility for auto-trust. Ranking is a candidate signal, never
 * proof of safety: a release is eligible only when its publisher is verified
 * and active, the listing that shares its exact source (repo + path) clears
 * every configured threshold, and no anomaly signal is present. Thresholds
 * come from configuration calibrated on real distributions; with no
 * composite threshold configured nothing is eligible.
 */
import type { AttestationReputation, SkillxReleaseManifest } from "@skillx/contracts";

export interface EligibilityThresholds {
  /** Minimum composite score in basis points (0..10000). Null = not calibrated, nothing eligible. */
  minCompositeBp: number | null;
  minRatings: number;
  minInstalls: number;
  /** Earlier published releases of the same package required. */
  minPriorReleases: number;
}

export interface ListingSignal {
  compositeScore: number;
  ratingCount: number;
  installCount: number;
  riskLabel: string | null;
}

export interface EligibilityInput {
  manifest: Pick<SkillxReleaseManifest, "publisher" | "sourceProvenance">;
  publisherState: string | null;
  listing: ListingSignal | null;
  priorPublishedReleases: number;
}

type ThresholdEnv = Partial<Record<"SKILLX_TRUST_MIN_COMPOSITE_BP" | "SKILLX_TRUST_MIN_RATINGS" | "SKILLX_TRUST_MIN_INSTALLS" | "SKILLX_TRUST_MIN_PRIOR_RELEASES", string>>;

function intSetting(raw: string | undefined, max: number): number | null {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw.trim());
  return n <= max ? n : null;
}

export function thresholdsFromEnv(env: ThresholdEnv): EligibilityThresholds {
  return {
    minCompositeBp: intSetting(env.SKILLX_TRUST_MIN_COMPOSITE_BP, 10000),
    minRatings: intSetting(env.SKILLX_TRUST_MIN_RATINGS, 1e9) ?? 0,
    minInstalls: intSetting(env.SKILLX_TRUST_MIN_INSTALLS, 1e12) ?? 0,
    minPriorReleases: intSetting(env.SKILLX_TRUST_MIN_PRIOR_RELEASES, 1e6) ?? 0,
  };
}

/** `owner/repo` lowercase, as `skills.source_repo` stores it; null when not a GitHub repo. */
export function listingRepo(url: string): string | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

export function decideEligibility(input: EligibilityInput, t: EligibilityThresholds): AttestationReputation {
  const reasons = new Set<string>();
  const publisherVerified = input.manifest.publisher.verifiedBy !== "none" && input.publisherState === "active";
  if (!publisherVerified) reasons.add("reputation.publisher_unverified");
  const l = input.listing;
  const compositeScoreBp = l ? Math.max(0, Math.min(10000, Math.round(l.compositeScore * 10000))) : 0;
  if (t.minCompositeBp === null) reasons.add("reputation.thresholds_unconfigured");
  if (l === null) reasons.add("reputation.no_listing_signal");
  else {
    if (t.minCompositeBp !== null && compositeScoreBp < t.minCompositeBp) reasons.add("reputation.below_composite_threshold");
    if (l.ratingCount < t.minRatings) reasons.add("reputation.insufficient_ratings");
    if (l.installCount < t.minInstalls) reasons.add("reputation.insufficient_installs");
    if (l.riskLabel === "danger" || l.riskLabel === "caution") reasons.add("reputation.listing_flagged");
  }
  if (input.priorPublishedReleases < t.minPriorReleases) reasons.add("reputation.insufficient_release_history");
  const eligible = reasons.size === 0;
  if (eligible) reasons.add("reputation.eligible");
  return { eligible, publisherVerified, compositeScoreBp, reasonCodes: [...reasons].sort() };
}

/** Loads the signals for one release and decides. */
export async function loadEligibility(
  db: D1Database,
  release: { packageId: string; releaseId: string; manifest: SkillxReleaseManifest },
  t: EligibilityThresholds,
): Promise<AttestationReputation> {
  const { manifest } = release;
  const publisher = await db.prepare("SELECT state FROM publishers WHERE handle = ?").bind(manifest.publisher.handle).first<{ state: string }>();
  const repo = manifest.sourceProvenance ? listingRepo(manifest.sourceProvenance.repo) : null;
  const listing =
    repo === null
      ? null
      : await db
          .prepare("SELECT composite_score, rating_count, install_count, risk_label FROM skills WHERE source_repo = ? AND source_path = ? LIMIT 1")
          .bind(repo, manifest.sourceProvenance!.path)
          .first<{ composite_score: number | null; rating_count: number | null; install_count: number | null; risk_label: string | null }>();
  const prior = await db
    .prepare("SELECT COUNT(*) AS n FROM package_releases WHERE package_id = ? AND id != ? AND release_state = 'published' AND created_at < (SELECT created_at FROM package_releases WHERE id = ?)")
    .bind(release.packageId, release.releaseId, release.releaseId)
    .first<{ n: number }>();
  return decideEligibility(
    {
      manifest,
      publisherState: publisher?.state ?? null,
      listing: listing
        ? { compositeScore: listing.composite_score ?? 0, ratingCount: listing.rating_count ?? 0, installCount: listing.install_count ?? 0, riskLabel: listing.risk_label }
        : null,
      priorPublishedReleases: prior?.n ?? 0,
    },
    t,
  );
}
