-- phase: expand
-- Restore must reopen with the same placement strategy the captured session ran under, not the pool default.
ALTER TABLE run_session_snapshots ADD COLUMN IF NOT EXISTS compute_strategy text;
