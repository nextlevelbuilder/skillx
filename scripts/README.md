# Data Seeding Scripts

Scripts for fetching, transforming, and seeding skill data into the SkillX database.

## Files

| Script | Purpose |
|--------|---------|
| `fetch-skillsmp-skills.mjs` | Fetch skills from SkillsMP API (single query, up to 5K) |
| `fetch-skillsmp-all.mjs` | Fetch ALL skills via multi-query strategy (130K+) |
| `build-seed-data.mjs` | Add manually curated skills to seed data |
| `seed-skills.mjs` | Seed skills to the SkillX API in batches (resumable) |
| `seed-data.json` | Combined seed data (~133K skills) |
| `seed-batches/` | Split batch files (1K skills each, 134 files) |
| `backfill-compatibility.mjs` | Recompute `skills.compatibility_json` from stored SKILL.md frontmatter (dry run by default) |

## Workflow

```
SkillsMP API ──► fetch-skillsmp-skills.mjs ──► seed-data.json ◄── build-seed-data.mjs (manual)
             ──► fetch-skillsmp-all.mjs    ──┘       │
                                                     ├──► split into seed-batches/*.json (1K each)
                                                     ▼
                                              seed-skills.mjs ──► /api/admin/seed ──► D1 + Vectorize
```

## Usage

### 1. Fetch skills from SkillsMP

```bash
SKILLSMP_API_KEY=sk_live_... node scripts/fetch-skillsmp-skills.mjs
SKILLSMP_API_KEY=sk_live_... node scripts/fetch-skillsmp-skills.mjs --reset  # start fresh
```

- Fetches up to 5,000 skills (100/page, 50 pages max)
- Resumable: saves progress to `.fetch-progress.json` after each page
- Merges new skills into `seed-data.json` (existing slugs preserved)
- Maps GitHub stars → `github_stars` (not `install_count`)

### 2. Add curated skills manually

Edit `build-seed-data.mjs` to add skills, then run:

```bash
node scripts/build-seed-data.mjs
```

### 3. Fetch ALL skills (multi-query)

```bash
SKILLSMP_API_KEY=sk_live_... node scripts/fetch-skillsmp-all.mjs
SKILLSMP_API_KEY=sk_live_... node scripts/fetch-skillsmp-all.mjs --reset
```

- Uses ~100+ keyword queries to bypass the 5K-per-query API cap
- Deduplicates across queries by skill ID
- Resumable: saves progress to `.fetch-all-progress.json`
- Fetched 133K+ unique skills in last run

### 4. Seed to database

```bash
# From seed-data.json (default)
ADMIN_SECRET=xxx API_URL=https://skillx.sh node scripts/seed-skills.mjs

# From batch files (recommended for large datasets)
ADMIN_SECRET=xxx API_URL=https://skillx.sh node scripts/seed-skills.mjs --from-batches
ADMIN_SECRET=xxx API_URL=https://skillx.sh node scripts/seed-skills.mjs --file=5        # single batch
ADMIN_SECRET=xxx API_URL=https://skillx.sh node scripts/seed-skills.mjs --range=6-134   # range of batches

# Options
--reset         Clear progress, seed all from scratch
--batch=N       Skills per batch sent to API (default: 50)
--skip-vectors  Skip Vectorize embedding (faster, backfill later)
--from-batches  Read from seed-batches/*.json instead of seed-data.json
--file=N        Seed only batch file N (e.g. --file=5 → batch-005.json)
--range=A-B     Seed batch files A through B (e.g. --range=6-134)
```

- Resumable: saves progress to `.seed-progress.json`
- Re-run without `--reset` to continue from last checkpoint
- Batch files: 134 files × 1K skills each in `seed-batches/`

## How It Works

1. `seed-skills.mjs` reads `seed-data.json` and sends batches to `POST /api/admin/seed`
2. API validates `X-Admin-Secret` header
3. For each skill:
   - Upserts into D1 via Drizzle ORM (conflict on `slug`)
   - Chunks content into ~512-token segments (10% overlap)
   - Generates 768-dim embeddings via Workers AI (bge-base-en-v1.5)
   - Upserts vectors to Vectorize index
4. Returns `{ skills: count, vectors: count }`

## Skill Schema

```json
{
  "name": "skill-name",
  "slug": "author-skill-name",
  "description": "Short description",
  "content": "Markdown content with features, usage, etc.",
  "author": "author-name",
  "source_url": "https://github.com/...",
  "category": "implementation|testing|planning|devops|security|documentation|marketing|database",
  "install_command": "npx skills add author/repo/skill",
  "version": "1.0.0",
  "is_paid": false,
  "price_cents": 0,
  "github_stars": 1234,
  "install_count": 0,
  "avg_rating": 7.2,
  "rating_count": 25
}
```

**Note:** `github_stars` and `install_count` are separate metrics. Stars come from GitHub; installs are tracked by actual usage.

## Idempotency

- D1 upserts on slug conflict (updates existing skills)
- Vectorize upserts replace existing vectors by ID
- Safe to run multiple times

## Leaderboard Recompute (Operations)

`run-recompute.sh` bulk-recomputes every skill's leaderboard composite score through
the admin endpoint. It loops batches client-side because a single `all=true` request is
capped at 50 batches to stay under the Worker CPU limit.

```bash
ADMIN_SECRET=xxx ./scripts/run-recompute.sh          # batch_size defaults to 10
ADMIN_SECRET=xxx ./scripts/run-recompute.sh 25       # larger batches (1..500)
```

- Calls `POST /api/admin/recompute` with the `X-Admin-Secret` header (never a query param)
- Resumable: checkpoint lives in KV, so re-run the same command after an interruption
- One run at a time: the server holds a D1 lease (`admin_job_leases`, migration `0025`). The script sends one `X-Recompute-Run` id on every request, so the lease covers the whole script run, gaps between requests included; a second copy gets `409 recompute_in_progress` and stops. A lease whose heartbeat is older than 2 minutes is taken over, so keep `DELAY` well below that. After an interruption, re-run with `RECOMPUTE_RUN_ID=<id printed at start>` to take the lease straight back.
- Batch size is bounded by `RECOMPUTE_BATCH_LIMIT` in `apps/web/app/lib/admin/batch-limit.ts`; the script refuses values outside it
- `API_URL` (default `https://skillx.sh/api/admin/recompute`) and `DELAY` (seconds between batches, default 1) are overridable via env

## Backfill Declared Compatibility

`backfill-compatibility.mjs` recomputes `skills.compatibility_json` from each row's stored
SKILL.md content with the same `@skillx/contracts` code the web writers use (frontmatter
`compatible` or `compatibility`, validated; invalid or absent is NULL). It never infers
compatibility from the body. Needs Node 22.18+ (it imports the TypeScript source through
`lib/ts-source-hooks.mjs`) and an authenticated `wrangler` for `--remote`.

```bash
node scripts/backfill-compatibility.mjs                      # dry run, local D1
node scripts/backfill-compatibility.mjs --remote             # dry run, remote D1 (read-only)
node scripts/backfill-compatibility.mjs --remote --sql=compat.sql   # emit UPDATEs to apply by hand
node scripts/backfill-compatibility.mjs --apply              # apply to local D1 only
```

- Prints `skills rows`, `declared`, `unknown` and the number of rows that would change
- `--page=N` rows per read (default 200); only rows whose content mentions `compatib`, or that
  already hold a value, are read
- Before emitting or applying SQL it writes each changed row's previous value to
  `--backup=<path>` (default `.compatibility-backfill-<time>.json`, git-ignored)
- `--apply` refuses `--remote`: back up D1 and apply the SQL by hand, following
  [Backfill declared compatibility](../docs/deployment-guide.md#backfill-declared-compatibility)
- Each emitted UPDATE is a compare-and-set on the previous value (`AND compatibility_json IS …`), so
  a row changed after the dry run is left alone and reappears as a change in the next dry run
- Idempotent: a second run reports `changes: 0`; `updated_at` is never touched
