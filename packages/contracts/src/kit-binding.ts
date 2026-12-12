/**
 * `skillx.kit-binding/v1`: the signed link from one `@agentkit/*` kit release
 * on SkillX to the AgentKit kit release(s) it ships in.
 *
 * An AgentKit entitlement lease (`typ: agentkit-lease+jwt`, issued by
 * agentkit.best) names packages as `{id, digest}`: `id` is the registry kit ID
 * (`engineer`) and `digest` the `sha256` of one active kit release of it in the
 * agentkit.best registry. A SkillX release manifest names neither, so the
 * registry signs this separate document with its release key (same canonical
 * bytes and Ed25519 rules as the manifest, `release-signature.ts`). It names
 * exactly one release by `manifestDigest` (`releaseManifestDigest`), the kit
 * read from the manifest's signed source path (`kits/<kit>/skills/<dir>`),
 * and the kit release digests the publisher declared. A lease package covers
 * the release when its `id` equals `kit` and its `digest` is listed.
 *
 * It is a separate document rather than a manifest member because manifest
 * verifiers (SkillX CLI, AgentKit CLI) check a closed member set: a new member
 * would make every older verifier refuse new kit releases.
 *
 * Validators and verifiers never throw on document input.
 */

import { canonicalJsonBytes } from "./canonical-json";
import { PACKAGE_NAME_PATTERN } from "./package-manifest";
import { RELEASE_VERSION_PATTERN, releaseManifestDigest, validateReleaseManifest } from "./release-manifest";
import type { SkillxReleaseManifest } from "./release-manifest";
import {
  RELEASE_SIGNATURE_ALGORITHM,
  ReleaseManifestError,
  checkCanonicalValue,
  checkFields,
  checkSignatureMembers,
  isReleaseTimestamp,
  parseReceivedDocument,
  signPayload,
  verifyPayload,
} from "./release-signature";
import type { ReleasePublicKeys } from "./release-signature";
import { isPlainObject, issue, validationFail, validationOk } from "./validation";
import type { ValidationIssue, ValidationResult } from "./validation";
import { RELEASE_DIGEST_PATTERN } from "./verification-evidence";

export const SKILLX_KIT_BINDING_SCHEMA_VERSION = "skillx.kit-binding/v1";
/** Most AgentKit kit release digests one binding lists (one per runtime and channel archive). */
export const MAX_KIT_RELEASE_DIGESTS = 64;
/** An AgentKit registry kit ID, as in `kits/<kit>/kit.yaml` and a lease package `id`. */
export const AGENTKIT_KIT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** `kits/<kit>/skills/<dir>`: the source layout of an AgentKit kit skill. */
const KIT_SOURCE_PATH = /^kits\/([a-z0-9][a-z0-9-]{0,63})\/skills\/[^/]+$/;

export const KIT_BINDING_CODES = {
  nonCanonical: "kit_binding.non_canonical",
  manifestMismatch: "kit_binding.manifest_mismatch",
  kitMismatch: "kit_binding.kit_mismatch",
} as const;

export interface UnsignedKitBinding {
  schemaVersion: typeof SKILLX_KIT_BINDING_SCHEMA_VERSION;
  /** `@agentkit/<slug>` of the release. */
  identity: string;
  version: string;
  /** Tree digest of the release (`releaseDigest` of its manifest). */
  releaseDigest: string;
  /** `releaseManifestDigest` of the signed manifest: names exactly one release. */
  manifestDigest: string;
  /** AgentKit registry kit ID, from the manifest's `sourceProvenance.path`. */
  kit: string;
  /** `sha256:<hex>` digests of the agentkit.best kit releases this release ships in; sorted, unique. */
  kitReleaseDigests: string[];
  /** The manifest's `createdAt`: a binding is fixed when the release is published. */
  issuedAt: string;
  keyId: string;
  signatureAlgorithm: typeof RELEASE_SIGNATURE_ALGORITHM;
}

export interface SkillxKitBinding extends UnsignedKitBinding {
  signature: string;
}

const FIELDS = [
  "schemaVersion", "identity", "version", "releaseDigest", "manifestDigest", "kit", "kitReleaseDigests", "issuedAt", "keyId", "signatureAlgorithm",
] as const;

/** The kit of an AgentKit kit skill source path, or null for any other layout. */
export function kitOfSourcePath(path: string | null | undefined): string | null {
  return typeof path === "string" ? (KIT_SOURCE_PATH.exec(path)?.[1] ?? null) : null;
}

/** The kit a valid manifest binds: only a `skillx.release/v2` kit release from the kit source layout has one. */
export function kitOfManifest(manifest: Pick<SkillxReleaseManifest, "provenance" | "sourceProvenance">): string | null {
  if (manifest.provenance?.provider !== "kit") return null;
  return kitOfSourcePath(manifest.sourceProvenance?.path);
}

function validateDigestList(value: unknown, issues: ValidationIssue[]): void {
  if (!Array.isArray(value)) {
    issues.push(issue("kitReleaseDigests", "type", "must be an array"));
    return;
  }
  if (value.length === 0 || value.length > MAX_KIT_RELEASE_DIGESTS) {
    issues.push(issue("kitReleaseDigests", "length", `must list 1 to ${MAX_KIT_RELEASE_DIGESTS} digests`));
  }
  value.forEach((digest: unknown, i) => {
    if (typeof digest !== "string" || !RELEASE_DIGEST_PATTERN.test(digest)) {
      issues.push(issue(`kitReleaseDigests[${i}]`, "pattern", "must match sha256:<64 lowercase hex>"));
    } else if (i > 0 && !(String(value[i - 1]) < digest)) {
      issues.push(issue(`kitReleaseDigests[${i}]`, "order", "digests must be unique and sorted"));
    }
  });
}

function collectIssues(input: unknown, requireSignature: boolean): ValidationIssue[] {
  if (!isPlainObject(input)) return [issue("", "type", "kit binding must be an object")];
  const issues: ValidationIssue[] = [];
  if (!checkCanonicalValue(input, issues)) return issues;
  checkFields(input, requireSignature ? [...FIELDS, "signature"] : FIELDS, "", SKILLX_KIT_BINDING_SCHEMA_VERSION, issues);
  if (input.schemaVersion !== SKILLX_KIT_BINDING_SCHEMA_VERSION) {
    issues.push(issue("schemaVersion", "unsupported_value", `must equal '${SKILLX_KIT_BINDING_SCHEMA_VERSION}'`));
  }
  if (typeof input.identity !== "string" || !PACKAGE_NAME_PATTERN.test(input.identity) || !input.identity.startsWith("@agentkit/")) {
    issues.push(issue("identity", "pattern", "must be an @agentkit/<slug> package name"));
  }
  if (typeof input.version !== "string" || !RELEASE_VERSION_PATTERN.test(input.version)) {
    issues.push(issue("version", "pattern", "must be a SemVer 2.0 version without build metadata"));
  }
  for (const field of ["releaseDigest", "manifestDigest"] as const) {
    if (typeof input[field] !== "string" || !RELEASE_DIGEST_PATTERN.test(input[field] as string)) {
      issues.push(issue(field, "pattern", "must match sha256:<64 lowercase hex>"));
    }
  }
  if (typeof input.kit !== "string" || !AGENTKIT_KIT_ID_PATTERN.test(input.kit)) {
    issues.push(issue("kit", "pattern", `must match ${AGENTKIT_KIT_ID_PATTERN.source}`));
  }
  validateDigestList(input.kitReleaseDigests, issues);
  if (!isReleaseTimestamp(input.issuedAt)) issues.push(issue("issuedAt", "format", "must be an RFC 3339 UTC timestamp with whole seconds"));
  checkSignatureMembers(input, requireSignature, issues);
  return issues;
}

/** Validates a signed `skillx.kit-binding/v1` document (structure only, not the signature). */
export function validateKitBinding(input: unknown): ValidationResult {
  const issues = collectIssues(input, true);
  return issues.length === 0 ? validationOk() : validationFail(issues);
}

/** The exact bytes a binding signature covers: the canonical JSON without `signature`. */
export function kitBindingSigningPayload(binding: UnsignedKitBinding | SkillxKitBinding): Uint8Array<ArrayBuffer> {
  const { signature: _signature, ...payload } = binding as Partial<SkillxKitBinding>;
  return canonicalJsonBytes(payload);
}

/** Signs a valid unsigned binding. Throws `ReleaseManifestError` when the binding or key is invalid. */
export async function signKitBinding(binding: UnsignedKitBinding, privateKey: CryptoKey): Promise<SkillxKitBinding> {
  const issues = collectIssues(binding, false);
  if (issues.length > 0) throw new ReleaseManifestError("invalid kit binding", issues);
  return { ...binding, signature: await signPayload(kitBindingSigningPayload(binding), privateKey) };
}

const fail = (path: string, code: string, message: string) => validationFail([issue(path, code, message)]);

/**
 * Verifies received binding bytes against the verified release manifest it
 * must describe: canonical bytes, structure, the same identity, version, tree
 * and manifest digest, the manifest's kit, then the signature. Invalid
 * `manifest` throws `ReleaseManifestError`; the document never throws.
 */
export async function verifyKitBinding(document: string | Uint8Array, publicKeys: ReleasePublicKeys, options: { manifest: SkillxReleaseManifest }): Promise<ValidationResult> {
  const manifestResult = validateReleaseManifest(options.manifest);
  if (!manifestResult.valid) throw new ReleaseManifestError("manifest option is not a valid release manifest", manifestResult.issues);
  const parsed = parseReceivedDocument(document, KIT_BINDING_CODES.nonCanonical);
  if (!("value" in parsed)) return parsed;
  const structure = validateKitBinding(parsed.value);
  if (!structure.valid) return structure;
  const binding = parsed.value as SkillxKitBinding;
  const { manifest } = options;
  if (binding.identity !== manifest.identity || binding.version !== manifest.version || binding.releaseDigest !== manifest.releaseDigest) {
    return fail("identity", KIT_BINDING_CODES.manifestMismatch, "describes another release");
  }
  if (binding.manifestDigest !== (await releaseManifestDigest(manifest))) {
    return fail("manifestDigest", KIT_BINDING_CODES.manifestMismatch, "describes another release manifest");
  }
  if (binding.kit !== kitOfManifest(manifest)) return fail("kit", KIT_BINDING_CODES.kitMismatch, "is not the kit of the manifest's signed source path");
  const failure = await verifyPayload(kitBindingSigningPayload(binding), binding.signature, binding.keyId, publicKeys);
  return failure === null ? validationOk() : validationFail([failure]);
}

/** True when an entitlement lease package (`{id, digest}`) covers the bound release. */
export function kitBindingCovers(binding: Pick<UnsignedKitBinding, "kit" | "kitReleaseDigests">, leasePackage: { id: string; digest: string }): boolean {
  return leasePackage.id === binding.kit && binding.kitReleaseDigests.includes(leasePackage.digest);
}
