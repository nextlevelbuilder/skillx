/**
 * The declared-compatibility backfill (`scripts/backfill-compatibility.mjs`):
 * its candidate query, plan and UPDATE statements run against a migrated
 * in-memory D1, with the web writer's column function, so a backfilled row is
 * byte-identical to one written on create/sync. A second run changes nothing.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { listingCompatibilityJson } from "~/lib/compatibility/declared-compatibility";
import { pageQuery, planPage, updateStatements } from "../../../../scripts/lib/compatibility-backfill.mjs";
import { FakeD1 } from "../releases/fake-d1";

const DECLARED = 'compatible:\n  agentkit:\n    status: declared\n    versions: ">=1.0.0"\n';
const skillMd = (frontmatter = "") => `---\nname: demo\n${frontmatter}---\n# Demo\n`;

let d1: FakeD1;

function insert(id: string, content: string, compatibility: string | null = null) {
  d1.raw
    .prepare(
      `INSERT INTO skills (id, name, slug, description, content, author, category, compatibility_json, created_at, updated_at)
       VALUES (?, ?, ?, 'd', ?, 'a', 'testing', ?, 1, 1)`,
    )
    .run(id, id, id, content, compatibility);
}

type Row = { id: string; content: string | null; compatibility_json: string | null };

/** Runs the script's loop: keyset pages, plan, then the statements. */
function backfill(pageSize: number) {
  let declared = 0;
  const changes: Array<{ id: string; before: string | null; after: string | null }> = [];
  for (let afterId: string | null = null; ; ) {
    const rows = d1.raw.prepare(pageQuery(afterId, pageSize)).all() as Row[];
    if (rows.length === 0) break;
    const page = planPage(rows, listingCompatibilityJson);
    declared += page.declared;
    changes.push(...page.changes);
    afterId = rows[rows.length - 1]!.id;
    if (rows.length < pageSize) break;
  }
  for (const statement of updateStatements(changes)) d1.raw.exec(statement);
  return { declared, changes };
}

const column = (id: string) => (d1.raw.prepare("SELECT compatibility_json AS v FROM skills WHERE id = ?").get(id) as { v: string | null }).v;

beforeEach(() => {
  d1 = new FakeD1();
  insert("a-declares", skillMd(DECLARED));
  insert("b-alias", skillMd(DECLARED.replace("compatible:", "compatibility:")));
  insert("c-invalid", skillMd("compatible:\n  agentkit:\n    status: maybe\n"));
  insert("d-stale", skillMd(), '{"agentkit":{"status":"declared"}}');
  insert("e-body-only", "# Demo\n\ncompatible: agentkit is mentioned only in the body\n");
  insert("f-plain", "# Plain skill");
  insert("g-quote's", skillMd(DECLARED));
});

describe("compatibility backfill", () => {
  it("sets declared rows, clears stale ones, and counts declared vs unknown", () => {
    const { declared, changes } = backfill(2);
    expect(declared).toBe(3);
    expect(changes.map((c) => c.id).sort()).toEqual(["a-declares", "b-alias", "d-stale", "g-quote's"]);
    const expected = listingCompatibilityJson(skillMd(DECLARED));
    expect(column("a-declares")).toBe(expected);
    expect(column("b-alias")).toBe(expected);
    expect(column("g-quote's")).toBe(expected);
    for (const id of ["c-invalid", "d-stale", "e-body-only", "f-plain"]) expect(column(id)).toBeNull();
  });

  it("records the previous value of each change and is idempotent", () => {
    const first = backfill(3);
    expect(first.changes.find((c) => c.id === "d-stale")).toEqual({ id: "d-stale", before: '{"agentkit":{"status":"declared"}}', after: null });
    expect(backfill(3).changes).toEqual([]);
  });

  it("reads wrangler's string 'null' as SQL NULL", () => {
    expect(planPage([{ id: "x", content: "null", compatibility_json: "null" }], listingCompatibilityJson)).toEqual({ declared: 0, changes: [] });
  });

  it("leaves updated_at alone", () => {
    backfill(10);
    expect((d1.raw.prepare("SELECT updated_at AS u FROM skills WHERE id = 'a-declares'").get() as { u: number }).u).toBe(1);
  });

  it("is compare-and-set: a row changed after planning keeps its newer value and shows up in the next dry run", () => {
    const page = planPage(d1.raw.prepare(pageQuery(null, 100)).all() as Row[], listingCompatibilityJson);
    expect(updateStatements(page.changes).every((sql) => /AND compatibility_json IS (NULL|'.*');$/.test(sql))).toBe(true);
    // A lazy sync rewrites two rows between the dry run and the hand-applied SQL.
    const newer = '{"codex":{"status":"declared"}}';
    d1.raw.prepare("UPDATE skills SET content = ?, compatibility_json = ? WHERE id = 'a-declares'").run(skillMd("compatible:\n  codex:\n    status: declared\n"), newer);
    d1.raw.prepare("UPDATE skills SET compatibility_json = ? WHERE id = 'd-stale'").run(newer);
    for (const statement of updateStatements(page.changes)) d1.raw.exec(statement);
    expect(column("a-declares")).toBe(newer);
    expect(column("d-stale")).toBe(newer);
    expect(column("b-alias")).toBe(listingCompatibilityJson(skillMd(DECLARED)));
    const verify = planPage(d1.raw.prepare(pageQuery(null, 100)).all() as Row[], listingCompatibilityJson);
    expect(verify.changes.map((c) => c.id)).toEqual(["d-stale"]);
  });
});
