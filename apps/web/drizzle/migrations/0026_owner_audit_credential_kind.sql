-- Owner-action audit: record how an account actor authenticated.
--
-- Strictly additive: one nullable `credential_kind` column on `package_audit` and on
-- `release_state_audit` (`session`, `api_key` or `agentkit_token`). Existing rows stay NULL
-- (unknown / legacy); there is no backfill, because the append-only triggers abort any UPDATE.
-- Adding a column does not fire those triggers. The new code writes the column on every insert,
-- so apply this migration before deploying it; code that predates it never reads the column.
--
-- Rollback: deploy the previous code first, then drop the columns (SQLite >= 3.35 drops in
-- place; the triggers fire on UPDATE and DELETE only). The last statement removes the wrangler
-- bookkeeping row so a later apply re-runs 0026:
--   ALTER TABLE `release_state_audit` DROP COLUMN `credential_kind`;
--   ALTER TABLE `package_audit` DROP COLUMN `credential_kind`;
--   DELETE FROM d1_migrations WHERE name = '0026_owner_audit_credential_kind.sql';

ALTER TABLE `package_audit` ADD `credential_kind` text;--> statement-breakpoint
ALTER TABLE `release_state_audit` ADD `credential_kind` text;