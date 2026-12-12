-- Signed kit bindings of @agentkit kit releases (entitlement leases, issue #203).
--
-- Strictly additive: two new tables, no existing row is read or changed. Publishing a kit
-- release with `kitReleaseDigests` writes them; lease-gated reads (off unless
-- SKILLX_AGENTKIT_LEASES is "1" and SKILLX_LEASE_AUDIENCES is set) read them. The new
-- code reads `release_kit_binding_digests` on every release read, so apply this migration
-- before deploying it; code that predates it never touches either table.
--
-- Rollback (deploy the previous code first; bindings are lost and kit releases must be
-- republished under a new version to bind again):
--   DROP TABLE `release_kit_binding_digests`;
--   DROP TABLE `release_kit_bindings`;
--   DELETE FROM d1_migrations WHERE name = '0027_release_kit_bindings.sql';
CREATE TABLE `release_kit_binding_digests` (
	`release_id` text NOT NULL,
	`kit` text NOT NULL,
	`kit_release_digest` text NOT NULL,
	PRIMARY KEY(`kit`, `kit_release_digest`, `release_id`),
	FOREIGN KEY (`release_id`) REFERENCES `package_releases`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_release_kit_binding_digests_release` ON `release_kit_binding_digests` (`release_id`);--> statement-breakpoint
CREATE TABLE `release_kit_bindings` (
	`release_id` text PRIMARY KEY NOT NULL,
	`kit` text NOT NULL,
	`document` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`release_id`) REFERENCES `package_releases`(`id`) ON UPDATE no action ON DELETE cascade
);
