/**
 * Signed kit bindings (`skillx.kit-binding/v1`, see @skillx/contracts
 * kit-binding.ts) of `@agentkit/*` kit releases.
 *
 * The `@agentkit` publisher declares, in the publish metadata member
 * `kitReleaseDigests`, the `sha256:<hex>` digests of the agentkit.best kit
 * releases this release ships in (the `kit_releases.sha256` an entitlement
 * lease names). The registry signs the binding with its release key in the
 * same publish, stores it next to the release row, and never changes it: a
 * replay must declare the same set, and a release published without one
 * stays unbound (publish a new version to bind it).
 */
import { MAX_KIT_RELEASE_DIGESTS, RELEASE_DIGEST_PATTERN, SKILLX_KIT_BINDING_SCHEMA_VERSION, canonicalJson, releaseManifestDigest, signKitBinding } from "@skillx/contracts";
import type { SkillxReleaseManifest } from "@skillx/contracts";
import { releaseError } from "./release-http";
import type { RegistrySigner } from "./sign-manifest";

export interface KitBindingRecord {
  kit: string;
  digests: string[];
  /** Canonical JSON of the signed binding. */
  document: string;
}

const invalidMetadata = (message: string) => releaseError(400, "release.invalid_metadata", message);

/**
 * The `kitReleaseDigests` metadata member: absent means no binding. Present,
 * it is a list of 1 to 64 `sha256:<64 lowercase hex>` strings, allowed only
 * on a kit release from the kit source layout; returned sorted and unique.
 */
export function parseKitReleaseDigests(value: unknown, kit: string | null): string[] | null {
  if (value === undefined) return null;
  if (kit === null) {
    throw invalidMetadata("kitReleaseDigests needs a kit release (provenance.provider kit) whose sourceProvenance.path is kits/<kit>/skills/<dir>");
  }
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_KIT_RELEASE_DIGESTS) {
    throw invalidMetadata(`kitReleaseDigests must list 1 to ${MAX_KIT_RELEASE_DIGESTS} agentkit.best kit release digests`);
  }
  if (!value.every((d): d is string => typeof d === "string" && RELEASE_DIGEST_PATTERN.test(d))) {
    throw invalidMetadata("each kitReleaseDigests entry must be sha256:<64 lowercase hex>, the sha256 of an agentkit.best kit release");
  }
  return [...new Set(value)].sort();
}

/** Signs the binding of a just-signed kit manifest. */
export async function signBinding(manifest: SkillxReleaseManifest, kit: string, digests: string[], signer: RegistrySigner): Promise<KitBindingRecord> {
  const binding = await signKitBinding(
    {
      schemaVersion: SKILLX_KIT_BINDING_SCHEMA_VERSION,
      identity: manifest.identity,
      version: manifest.version,
      releaseDigest: manifest.releaseDigest,
      manifestDigest: await releaseManifestDigest(manifest),
      kit,
      kitReleaseDigests: digests,
      issuedAt: manifest.createdAt,
      keyId: signer.keyId,
      signatureAlgorithm: "ed25519",
    },
    signer.privateKey,
  );
  return { kit, digests, document: canonicalJson(binding) };
}

/** Statements that store the binding, each a no-op unless release `releaseId` was inserted by the same batch. */
export function bindingStatements(db: D1Database, releaseId: string, binding: KitBindingRecord, createdAt: number): D1PreparedStatement[] {
  const exists = "WHERE EXISTS (SELECT 1 FROM package_releases WHERE id = ?)";
  return [
    db
      .prepare(`INSERT INTO release_kit_bindings (release_id, kit, document, created_at) SELECT ?, ?, ?, ? ${exists}`)
      .bind(releaseId, binding.kit, binding.document, createdAt, releaseId),
    ...binding.digests.map((digest) =>
      db
        .prepare(`INSERT INTO release_kit_binding_digests (release_id, kit, kit_release_digest) SELECT ?, ?, ? ${exists}`)
        .bind(releaseId, binding.kit, digest, releaseId),
    ),
  ];
}

/** A replay may not change a release's binding: the same digests, or none requested. */
export async function assertSameBinding(db: D1Database, releaseId: string, requested: string[] | null, label: string): Promise<void> {
  if (requested === null) return;
  const { results } = await db
    .prepare("SELECT kit_release_digest AS digest FROM release_kit_binding_digests WHERE release_id = ? ORDER BY kit_release_digest")
    .bind(releaseId)
    .all<{ digest: string }>();
  const stored = results.map((row) => row.digest);
  if (stored.length === requested.length && stored.every((digest, i) => digest === requested[i])) return;
  const detail = stored.length === 0 ? "without a kit binding" : `bound to ${stored.length} other kit release digest(s)`;
  throw releaseError(409, "release.kit_binding_conflict", `${label} already exists ${detail}; a binding never changes, so publish a new version to bind it`);
}

/** Most bindings one discovery answer lists. */
export const MAX_LISTED_BINDINGS = 500;

export interface ListedBinding {
  identity: string;
  version: string;
  releaseDigest: string;
  state: string;
  binding: string;
}

/**
 * Bindings that list `kit` + `digest`, for releases in a served state of
 * live packages, by package name then oldest first. Access rules of the bytes are applied by the
 * read routes; this only names the releases.
 */
export async function listBindings(db: D1Database, kit: string, digest: string): Promise<ListedBinding[]> {
  const { results } = await db
    .prepare(
      `SELECT p.name, r.version, r.release_digest, r.release_state, k.document
         FROM release_kit_binding_digests b
         JOIN release_kit_bindings k ON k.release_id = b.release_id
         JOIN package_releases r ON r.id = b.release_id
         JOIN packages p ON p.id = r.package_id
        WHERE b.kit = ? AND b.kit_release_digest = ? AND p.kit = b.kit AND p.deleted_at IS NULL
          AND r.release_state IN ('published', 'yanked')
        ORDER BY p.name, r.created_at, r.id LIMIT ?`,
    )
    .bind(kit, digest, MAX_LISTED_BINDINGS)
    .all<{ name: string; version: string; release_digest: string; release_state: string; document: string }>();
  return results.map((row) => ({ identity: row.name, version: row.version, releaseDigest: row.release_digest, state: row.release_state, binding: row.document }));
}
