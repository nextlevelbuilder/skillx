import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

/**
 * Migration 0026 (owner-audit credential kind) must be strictly additive: one
 * nullable column on each append-only audit table, existing rows kept NULL,
 * the triggers still refusing UPDATE and DELETE, and its recorded rollback SQL
 * restoring the 0025 schema and wrangler's bookkeeping.
 */
const MIGRATIONS_DIR = fileURLToPath(new URL("../../drizzle/migrations", import.meta.url));
const MIGRATION = "0026_owner_audit_credential_kind.sql";
const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
const BEFORE = files.filter((f) => f < MIGRATION);
const read = (file: string) => readFileSync(join(MIGRATIONS_DIR, file), "utf-8");

function apply(raw: DatabaseSync, list: string[]) {
  for (const file of list) for (const statement of read(file).split("--> statement-breakpoint")) if (statement.trim() !== "") raw.exec(statement);
}

const schema = (raw: DatabaseSync) => raw.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
const auditRows = (raw: DatabaseSync) => ["package_audit", "release_state_audit"].map((t) => raw.prepare(`SELECT * FROM ${t} ORDER BY id`).all());

function rollbackSql(): string[] {
  const lines = read(MIGRATION).split("\n");
  const start = lines.findIndex((line) => line.startsWith("-- Rollback"));
  expect(start).toBeGreaterThanOrEqual(0);
  return lines
    .slice(start + 1)
    .filter((line) => line.startsWith("--"))
    .map((line) => /^--\s{3}(.+;)\s*$/.exec(line)?.[1])
    .filter((statement): statement is string => statement !== undefined);
}

function seeded(): DatabaseSync {
  const raw = new DatabaseSync(":memory:");
  raw.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)");
  apply(raw, BEFORE);
  for (const file of BEFORE) raw.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(file);
  raw.exec(`
    INSERT INTO release_state_audit (id, subject_kind, subject_id, actor_kind, actor_id, from_state, to_state, outcome, reason, created_at)
      VALUES ('rsa-1', 'release', 'rel-1', 'user', 'u', 'published', 'yanked', 'applied', NULL, 1);
    INSERT INTO package_audit (id, subject_kind, subject_id, subject_name, actor_kind, actor_id, action, from_value, to_value, created_at)
      VALUES ('pau-1', 'package', 'pkg-1', '@p/s', 'user', 'u', 'delete', 'live', 'deleted', 1);
  `);
  return raw;
}

describe("migration 0026_owner_audit_credential_kind", () => {
  it("follows 0025 and is recorded in the drizzle journal", () => {
    expect(BEFORE.at(-1)).toBe("0025_admin_job_leases.sql");
    const journal = JSON.parse(read("meta/_journal.json")) as { entries: Array<{ idx: number; tag: string }> };
    expect(journal.entries.find((e) => e.tag === "0026_owner_audit_credential_kind")).toMatchObject({ idx: 26 });
  });

  it("only adds a nullable credential_kind column to the two audit tables", () => {
    const statements = read(MIGRATION)
      .split("--> statement-breakpoint")
      .map((s) => s.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").trim())
      .filter((s) => s !== "");
    expect(statements).toEqual(["ALTER TABLE `package_audit` ADD `credential_kind` text;", "ALTER TABLE `release_state_audit` ADD `credential_kind` text;"]);
  });

  it("keeps existing rows NULL and the audit append-only", () => {
    const raw = seeded();
    apply(raw, [MIGRATION]);
    for (const table of ["package_audit", "release_state_audit"]) {
      expect(raw.prepare(`SELECT credential_kind FROM ${table}`).all()).toEqual([{ credential_kind: null }]);
      expect(() => raw.exec(`UPDATE ${table} SET credential_kind = 'session'`)).toThrow(/append-only/);
      expect(() => raw.exec(`DELETE FROM ${table}`)).toThrow(/append-only/);
    }
  });

  it("rolls back to the 0025 schema with the recorded SQL, keeping rows, and applies again", () => {
    const raw = seeded();
    const schemaBefore = schema(raw);
    const rowsBefore = auditRows(raw);
    apply(raw, [MIGRATION]);
    raw.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(MIGRATION);
    raw.exec("INSERT INTO package_audit (id, subject_kind, subject_id, subject_name, actor_kind, actor_id, action, created_at, credential_kind) VALUES ('pau-2', 'kit', 'k', '@p/k', 'user', 'u', 'delete', 2, 'agentkit_token')");
    const rollback = rollbackSql();
    expect(rollback).toHaveLength(3);
    for (const statement of rollback) raw.exec(statement);
    expect(schema(raw)).toEqual(schemaBefore);
    expect(auditRows(raw)[1]).toEqual(rowsBefore[1]);
    expect((raw.prepare("SELECT name FROM d1_migrations ORDER BY id").all() as Array<{ name: string }>).map((r) => r.name)).toEqual(BEFORE);
    apply(raw, [MIGRATION]);
    expect(raw.prepare("SELECT credential_kind FROM package_audit ORDER BY id").all()).toEqual([{ credential_kind: null }, { credential_kind: null }]);
  });
});
