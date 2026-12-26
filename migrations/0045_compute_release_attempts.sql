-- phase: expand
-- How many times Run has asked the provider to delete a rental (plan new 282). A rental from before this column
-- starts at 0, so it gets the full number of tries; after the last one it is marked release_failed and only probed.
ALTER TABLE run_compute_rentals ADD COLUMN IF NOT EXISTS release_attempts integer NOT NULL DEFAULT 0;
