-- phase: expand
-- Restore must reopen the same desk the snapshot captured, including its task-origin boundary
-- (run_sessions.task_origins). Snapshots taken before this migration restore without origins (null).
ALTER TABLE run_session_snapshots ADD COLUMN IF NOT EXISTS task_origins jsonb;
-- Content digest of the captured actor profile (decrypted value). updated_at cannot version it: ending
-- a session re-seals the same sign-ins with a fresh timestamp. Restore refuses when the digest moved.
ALTER TABLE run_session_snapshots ADD COLUMN IF NOT EXISTS profile_digest text;
