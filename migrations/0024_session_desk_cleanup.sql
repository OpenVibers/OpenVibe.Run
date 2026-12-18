-- phase: expand
-- A stopped session keeps the exact desk tuple when Bot's allocation might still finish.
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS desk_cleanup_after bigint;
CREATE INDEX IF NOT EXISTS run_sessions_desk_cleanup_due ON run_sessions (desk_cleanup_after, id)
    WHERE state = 'ended' AND desk_cleanup_after IS NOT NULL;
