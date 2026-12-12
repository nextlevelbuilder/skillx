-- One-row-per-job lock for admin jobs that must not overlap (POST /api/admin/recompute).
-- A run claims its row with a conditional upsert and refreshes heartbeat_at (epoch ms) per batch.
-- Rollback: deploy the previous code, then DROP TABLE admin_job_leases;
CREATE TABLE `admin_job_leases` (
	`job` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`heartbeat_at` integer NOT NULL
);
