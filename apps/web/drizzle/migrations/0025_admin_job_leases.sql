CREATE TABLE `admin_job_leases` (
	`job` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`heartbeat_at` integer NOT NULL
);
