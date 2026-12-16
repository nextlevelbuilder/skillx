#!/usr/bin/env node

/**
 * Backfill `skills.compatibility_json` from each row's stored SKILL.md content.
 *
 *   node scripts/backfill-compatibility.mjs [--remote] [--page=200] [--sql=<path>] [--apply]
 *
 * Dry run by default: reads D1 (local unless --remote), prints how many rows declare a valid
 * compatibility map and how many stay unknown, and how many rows would change. The value is computed
 * by the same `@skillx/contracts` code the web writers use (frontmatter `compatible` or
 * `compatibility`, validated; invalid or absent is NULL). Nothing is inferred from content.
 *
 * --sql=<path>  write the UPDATE statements to a file (review it, then run it yourself)
 * --apply       run them against the LOCAL database only; remote is applied manually after a backup
 *               (docs/deployment-guide.md, "Backfill declared compatibility")
 *
 * Before emitting or applying SQL it writes a JSON file of every changed row's previous value
 * (--backup=<path>, default .compatibility-backfill-<time>.json in the working directory).
 * Requires Node 22.18+ (built-in TypeScript type stripping).
 */

import { execFileSync } from 'child_process';
import { mkdir, unlink, writeFile } from 'fs/promises';
import { createRequire, register } from 'module';
import { dirname, join, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { pageQuery, planPage, updateStatements } from './lib/compatibility-backfill.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, '..', 'apps', 'web');
const DECLARED_TS = join(__dirname, '..', 'packages', 'contracts', 'src', 'compatibility', 'declared.ts');
const DB_NAME = 'skillx-db';
// Run wrangler's own entry with this Node: `npx` is a .cmd shim on Windows, which execFileSync cannot spawn.
const WRANGLER_JS = createRequire(join(WEB_DIR, 'package.json')).resolve('wrangler/bin/wrangler.js');
const wrangler = (wranglerArgs, options) => execFileSync(process.execPath, [WRANGLER_JS, ...wranglerArgs], options);

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const valueOf = (flag) => {
  const hit = args.find((a) => a.startsWith(`${flag}=`));
  return hit ? hit.split('=').slice(1).join('=') : null;
};

/** The writers' column function (`listingCompatibilityJson` in apps/web), from the contracts source. */
async function loadComputeColumn() {
  register(pathToFileURL(join(__dirname, 'lib', 'ts-source-hooks.mjs')));
  const { compatibilityColumn, declarationFromFrontmatter } = await import(pathToFileURL(DECLARED_TS).href);
  return (content) => (content ? compatibilityColumn(declarationFromFrontmatter(content)) : null);
}

function d1Query(remote, query) {
  const out = wrangler(
    ['d1', 'execute', DB_NAME, remote ? '--remote' : '--local', '--json', '--command', query],
    { cwd: WEB_DIR, encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024 },
  );
  try {
    // wrangler may print notices (for example about a proxy) before the JSON array.
    return JSON.parse(out.slice(out.search(/^\[/m)))[0]?.results ?? [];
  } catch (error) {
    throw new Error(`wrangler returned unparseable JSON: ${error.message}`);
  }
}

async function main() {
  const remote = has('--remote');
  if (remote && has('--apply')) {
    throw new Error('--apply only supports the local database; emit --sql and apply it to remote D1 after a backup.');
  }
  const pageSize = Math.max(1, Math.min(1000, Number(valueOf('--page') ?? 200) || 200));
  const computeColumn = await loadComputeColumn();
  console.log(`Reading ${remote ? 'REMOTE (read-only)' : 'local'} D1 ${DB_NAME}.`);

  const total = Number(d1Query(remote, 'SELECT COUNT(*) AS n FROM skills;')[0]?.n ?? 0);
  let scanned = 0;
  let declared = 0;
  const changes = [];
  for (let afterId = null; ; ) {
    const rows = d1Query(remote, pageQuery(afterId, pageSize));
    if (rows.length === 0) break;
    const page = planPage(rows, computeColumn);
    scanned += rows.length;
    declared += page.declared;
    changes.push(...page.changes);
    afterId = String(rows[rows.length - 1].id);
    if (rows.length < pageSize) break;
  }

  const setCount = changes.filter((c) => c.after !== null).length;
  console.log(`skills rows: ${total} | candidates scanned: ${scanned}`);
  console.log(`declared: ${declared} | unknown: ${total - declared}`);
  console.log(`changes: ${changes.length} (set: ${setCount}, cleared to NULL: ${changes.length - setCount})`);
  if (changes.length === 0) return console.log('Nothing to change.');
  const sqlPath = valueOf('--sql');
  if (!sqlPath && !has('--apply')) {
    return console.log('\nDry run. Pass --sql=<path> to emit SQL or --apply to run it on the local database.');
  }

  const backupPath = resolve(valueOf('--backup') ?? join(process.cwd(), `.compatibility-backfill-${Date.now()}.json`));
  await mkdir(dirname(backupPath), { recursive: true });
  await writeFile(backupPath, `${JSON.stringify({ remote, total, declared, changes }, null, 2)}\n`);
  console.log(`previous values written: ${backupPath}`);

  const statements = updateStatements(changes);
  if (sqlPath) {
    await writeFile(resolve(sqlPath), `${statements.join('\n')}\n`);
    console.log(`SQL written: ${resolve(sqlPath)}`);
  }
  if (has('--apply')) {
    const tmp = join(WEB_DIR, '.compatibility-backfill-tmp.sql');
    await writeFile(tmp, `${statements.join('\n')}\n`);
    try {
      wrangler(['d1', 'execute', DB_NAME, '--local', '--file', tmp], { cwd: WEB_DIR, stdio: 'inherit' });
      console.log('Applied to local D1.');
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }
}

main().catch((error) => {
  console.error(`backfill failed: ${error.message}`);
  process.exit(1);
});
