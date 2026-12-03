# Security attestation contract (`skillx.security-attestation/v1`)

Status: **frozen v1** (epic #183, consumer AgentKit #3771). Changes after the
freeze are additive under a new `schemaVersion`; `v1` documents and vectors
never change.

SkillX assesses each immutable public release centrally and publishes a
signed, expiring **Security Trust Attestation** for that exact release.
AgentKit verifies it locally and may auto-trust the release (tier T1) without
running local Jev. The attestation is evidence, never authority: it grants
no execution, filesystem, network or secret capability.

Source: `packages/contracts/src/security-attestation*.ts`.
Cross-language vectors: `packages/contracts/src/fixtures/security-attestation-v1.json`.

## Reuse, not a parallel registry

| Concern | Reused contract |
| --- | --- |
| Release identity | `skillx.release/v1` / `v2` manifest: `identity`, `version`, `releaseDigest`, manifest digest |
| Lifecycle (published, yanked, quarantined) | `skillx.release-status/v1`, authoritative and checked first |
| Canonical bytes, Ed25519, key IDs | `release-signature.ts` (same rules as manifests and statuses) |
| Freshness and anti-rollback | Same model as status: `expiresAt`, per-`manifestDigest` `sequence` |

The attestation binds to `releaseDigest` **and** `manifestDigest`. It never
names a slug, a publisher, a mutable listing or a URL. A new version has a
new manifest digest and needs its own attestation, even when the publisher
or package ranks highly.

## Document

The canonical JSON (members sorted, no whitespace, integers only) of:

| Member | Type | Rule |
| --- | --- | --- |
| `schemaVersion` | string | `skillx.security-attestation/v1`; any other value is rejected |
| `identity`, `version` | string | equal to the manifest's |
| `releaseDigest`, `manifestDigest` | `sha256:<hex>` | equal to the verified manifest's |
| `verdict` | `trusted` \| `untrusted` \| `revoked` | see consistency rules |
| `assessment.riskLevel` | `LOW` \| `MEDIUM` \| `HIGH` \| `CRITICAL` \| `UNKNOWN` | |
| `assessment.coverage` | `complete` \| `partial` \| `none` | `complete` = every file and declared dependency assessed by every engine |
| `assessment.confidence` | `low` \| `medium` \| `high` | ordinal, **not** a calibrated probability |
| `assessment.engines[]` | `{kind: static\|semantic, id, version, outcome: completed\|failed\|not_run, modelRevision?}` | max 8; `modelRevision` required for a completed semantic engine, forbidden on static |
| `assessment.findings[]` | `{category, severity: LOW..CRITICAL, engine, ruleId, path?}` | max 64; `path` is a tree path, never content |
| `assessment.reasonCodes[]` | lowercase dotted codes | sorted, unique, max 32 |
| `assessment.policyVersion`, `rubricVersion` | string | scanner/rubric/policy revisions for cache and audit |
| `reputation.eligible`, `publisherVerified` | boolean | |
| `reputation.compositeScoreBp` | integer 0..10000 | leaderboard composite score in basis points; a signal, never proof of safety |
| `reputation.reasonCodes[]` | as above | |
| `issuedAt`, `expiresAt` | RFC 3339 UTC, whole seconds | `0 < expiresAt − issuedAt ≤ 7 days`; the registry re-signs daily with 24 h |
| `sequence` | integer ≥ 1 | strictly increasing per `manifestDigest` |
| `keyId`, `signatureAlgorithm`, `signature` | | `ed25519`, padded base64 over the canonical JSON without `signature` |

Unknown members, unknown enum values and floats are rejected even when
correctly signed (fail closed).

### Threat categories

`prompt_injection` (incl. indirect), `credential_access`, `data_exfiltration`,
`destructive_write`, `privilege_escalation`, `hidden_instructions`
(hidden/encoded/invisible content), `persistence`, `remote_dependency`
(remote downloads and mutable dependencies), `unsafe_script`,
`network_behavior`.

### Consistency rules (`attestation.inconsistent`)

1. `riskLevel` is never below the most severe finding; `UNKNOWN` cannot hide a
   `HIGH`/`CRITICAL` finding. Model output never lowers a deterministic finding.
2. Coverage other than `complete` is `UNKNOWN` unless findings prove `HIGH` or
   `CRITICAL`. **An incomplete scan is never `LOW`.**
3. `complete` coverage requires every listed engine `completed`.
4. `verdict: trusted` requires `LOW` risk, `complete` coverage, a completed
   `static` and a completed `semantic` engine, no finding above `LOW`, and
   `reputation.eligible`. Pending, failed or unavailable semantic assessment
   therefore can never be trusted.
5. `reputation.eligible` requires `publisherVerified`.

## Verification order (consumer)

1. Verify the manifest, then the release status (existing vectors).
2. Canonical bytes (`attestation.non_canonical`), structure and consistency.
3. `attestation.identity_mismatch`, `attestation.digest_mismatch`,
   `attestation.manifest_mismatch`, `attestation.issued_before_release`.
4. Signature: `signature.unknown_key` | `signature.invalid_key` | `signature.mismatch`.
5. `attestation.not_yet_valid` (issuedAt > now + 300 s), `attestation.expired`.
6. Against the last accepted attestation for the manifest: `attestation.rollback`,
   `attestation.conflict`, `attestation.issued_at_regression`,
   `attestation.invalid_transition` (`revoked` is terminal).

## Auto-trust decision and precedence

`decideAutoTrust(attestation, status)` returns trusted **only** for a verified
`trusted` attestation together with a verified, unexpired `published` status
for the same manifest digest. Denials, in precedence order:

1. `deny.status_mismatch`: missing, invalid or other-release status.
2. `deny.release_not_published`: yanked, quarantined or draft; status wins over any verdict.
3. `deny.revoked`.
4. `deny.not_trusted`: `untrusted`, including pending assessment.

Hard denials that sit before this decision and are independent of reputation:
invalid signature, digest/manifest mismatch, unknown schema or key, rollback,
expiry, a revoked publisher (its releases are quarantined or yanked by status)
and a quarantined release. An absent attestation (HTTP 404) means
"unverified" (AgentKit T3), never trusted.

## Read API

| Endpoint | Response |
| --- | --- |
| `GET /api/v1/packages/@{publisher}/{slug}/releases/{version}/attestation` | `200` the canonical signed attestation (`application/json`); `404 not_found` when the release has none (unverified) or is not visible to the caller |
| `GET /api/v1/packages/@{publisher}/{slug}/releases/{version}/status` | existing signed status; fetch both |
| `GET /api/v1/keys` | registry key IDs (informational; clients pin public keys) |

Only public releases are attested. Private and unlisted content is never
assessed by this pipeline. Same flag (`SKILLX_RELEASES_API`), rate limiter and
cache headers as the status endpoint.

## Registry implementation and rollout

- Route: `apps/web/app/routes/api.v1.release-attestation.ts` →
  `lib/trust/attestation-issue.ts` (lazy, monotonic, compare-and-set on
  `package_releases.attestation_sequence`, documents in R2 under
  `attestations/sha256/<hex>.json`, reused while current and younger than 12 h).
- Engines: static (`lib/trust/static-assessment.ts`, engine `skillx-static`)
  and semantic (`jev-system-one`), cached in `release_assessments` by tree
  digest + engine version + rubric version (migration `0024`).
- Reputation: `lib/trust/reputation-eligibility.ts`.
- Configuration (Worker vars, all optional):

| Var | Effect |
| --- | --- |
| `SKILLX_TRUST_ATTESTATIONS` | `1`/`true` enables the endpoint; default off (404). Kill switch: set `0` and redeploy |
| `SKILLX_TRUST_RUBRIC_VERSION` | semantic rubric to require (default `skill-security.1`); changing it forces reassessment |
| `SKILLX_TRUST_MIN_COMPOSITE_BP` | composite threshold in basis points; **unset = nothing is eligible** |
| `SKILLX_TRUST_MIN_RATINGS`, `SKILLX_TRUST_MIN_INSTALLS`, `SKILLX_TRUST_MIN_PRIOR_RELEASES` | further eligibility minimums (default 0) |

- Verdict rules on the registry: publisher not active, a quarantined release
  or tree, or an admin revocation issue `revoked` (terminal); a yanked release
  is `untrusted` with `status.release_yanked`, since a yank can be undone.
- Publishing never waits for assessment: a release without a semantic result
  is attested `untrusted`/`UNKNOWN` until one is recorded.
- Apply migration 0024 to remote D1 before enabling the flag.

## Keys, revocation, offline

- **Keys**: attestations are signed by the registry release signing key(s)
  (same key set clients already pin). The `schemaVersion` inside the signed
  bytes separates attestations from manifests and statuses. Rotation follows
  the release key rotation; a compromised key is removed from the client key
  set, which invalidates every attestation it signed.
- **Revocation**: a signed higher-`sequence` attestation with `verdict:
  revoked`, issued on incident reports, publisher revocation, yank or
  quarantine, key compromise, or loss of eligibility. Scanner/policy/model
  updates trigger reassessment, which may issue `untrusted`.
- **Offline window**: lifetime ≤ 7 days, normally 24 h. An expired attestation
  never authorizes a new install or resolution; it may only describe content
  already installed. The bounded offline revocation delay is therefore the
  attestation lifetime held by the client (≤ 24 h under normal re-signing).

## Not in v1

No safety guarantee, no capability grants, no private-skill assessment, no
calibrated probabilities. Numerical reputation thresholds and Jev
provider/model pins are operational configuration reviewed before
production auto-trust is enabled.
