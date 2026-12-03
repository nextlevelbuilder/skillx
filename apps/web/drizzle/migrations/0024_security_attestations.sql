CREATE TABLE `release_assessments` (
	`release_digest` text NOT NULL,
	`engine_kind` text NOT NULL,
	`engine_id` text NOT NULL,
	`engine_version` text NOT NULL,
	`rubric_version` text NOT NULL,
	`outcome` text NOT NULL,
	`model_revision` text,
	`coverage` text NOT NULL,
	`findings_json` text NOT NULL,
	`reason_codes_json` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`release_digest`, `engine_kind`, `engine_version`, `rubric_version`)
);
--> statement-breakpoint
ALTER TABLE `package_releases` ADD `attestation_sequence` integer;--> statement-breakpoint
ALTER TABLE `package_releases` ADD `attestation_issued_at` integer;--> statement-breakpoint
ALTER TABLE `package_releases` ADD `attestation_key` text;--> statement-breakpoint
ALTER TABLE `package_releases` ADD `attestation_revoked_at` integer;--> statement-breakpoint
ALTER TABLE `package_releases` ADD `attestation_revoked_reason` text;