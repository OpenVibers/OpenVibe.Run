-- phase: expand
-- Pending restored desks must still open the profile that was verified at restore.
-- No profile content is copied; this private pin is dropped once placement ends.
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS restore_profile_digest text;
