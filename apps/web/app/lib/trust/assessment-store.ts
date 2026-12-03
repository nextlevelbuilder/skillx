/**
 * `release_assessments`: engine results cached by immutable tree digest and
 * engine/rubric versions, so a tree released under several versions is
 * assessed once and a new engine or rubric version is a cache miss. Rows hold
 * rule ids and paths only, never file content.
 */
import { readTree } from "~/lib/releases/release-tree-read";
import type { EngineResult } from "./attestation-compose";
import { STATIC_ENGINE, assessStatic } from "./static-assessment";

/** Rubric column value for the static engine, which has no semantic rubric. */
export const STATIC_RUBRIC = "static";

interface Row {
  engine_kind: string;
  engine_id: string;
  engine_version: string;
  outcome: string;
  model_revision: string | null;
  coverage: string;
  findings_json: string;
  reason_codes_json: string;
}

function toResult(row: Row): EngineResult {
  return {
    engine: {
      kind: row.engine_kind as "static" | "semantic",
      id: row.engine_id,
      version: row.engine_version,
      outcome: row.outcome as "completed" | "failed" | "not_run",
      ...(row.model_revision ? { modelRevision: row.model_revision } : {}),
    },
    coverage: row.coverage as EngineResult["coverage"],
    findings: JSON.parse(row.findings_json),
    reasonCodes: JSON.parse(row.reason_codes_json),
  };
}

const COLUMNS = "engine_kind, engine_id, engine_version, outcome, model_revision, coverage, findings_json, reason_codes_json";

/** The latest semantic result for `rubricVersion`, or null when none was recorded. */
export async function semanticResult(db: D1Database, releaseDigest: string, rubricVersion: string): Promise<EngineResult | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM release_assessments WHERE release_digest = ? AND engine_kind = 'semantic' AND rubric_version = ? ORDER BY created_at DESC LIMIT 1`)
    .bind(releaseDigest, rubricVersion)
    .first<Row>();
  return row ? toResult(row) : null;
}

export async function putResult(db: D1Database, releaseDigest: string, rubricVersion: string, result: EngineResult, nowMs: number): Promise<void> {
  const e = result.engine;
  await db
    .prepare(
      `INSERT OR REPLACE INTO release_assessments (release_digest, engine_kind, engine_id, engine_version, rubric_version, outcome, model_revision, coverage, findings_json, reason_codes_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(releaseDigest, e.kind, e.id, e.version, rubricVersion, e.outcome, e.modelRevision ?? null, result.coverage, JSON.stringify(result.findings), JSON.stringify(result.reasonCodes), nowMs)
    .run();
}

/**
 * The static result for the current engine version: cached, or computed from
 * the stored artifact (never executed) and cached. An unreadable artifact is
 * a `failed` engine with no coverage, which can never be trusted.
 */
export async function staticResult(db: D1Database, bucket: R2Bucket, release: { releaseDigest: string; artifactKey: string | null }, nowMs: number): Promise<EngineResult> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM release_assessments WHERE release_digest = ? AND engine_kind = 'static' AND engine_version = ? AND rubric_version = ?`)
    .bind(release.releaseDigest, STATIC_ENGINE.version, STATIC_RUBRIC)
    .first<Row>();
  if (row) return toResult(row);
  let result: EngineResult;
  try {
    const object = release.artifactKey === null ? null : await bucket.get(release.artifactKey);
    if (object === null) throw new Error("artifact missing");
    const { tree, contents } = await readTree(new Uint8Array(await object.arrayBuffer()));
    if (tree.digest !== release.releaseDigest) throw new Error("artifact tree does not match the release digest");
    const s = assessStatic(tree.files.map((f) => ({ path: f.path, bytes: contents.get(f.path)! })));
    result = { engine: s.engine, coverage: s.coverage, findings: s.findings, reasonCodes: s.reasonCodes };
  } catch (error) {
    console.error("static assessment failed:", error instanceof Error ? error.message : String(error));
    // Not cached: a transient storage failure is retried on the next read.
    return { engine: { ...STATIC_ENGINE, outcome: "failed" }, coverage: "none", findings: [], reasonCodes: ["assessment.static_failed"] };
  }
  await putResult(db, release.releaseDigest, STATIC_RUBRIC, result, nowMs);
  return result;
}
