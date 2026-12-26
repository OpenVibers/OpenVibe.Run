-- phase: expand
-- A desk Run could not close is retried a bounded number of times (server/sessions/service.js); after the last try
-- the session keeps the time it gave up, so its status says the desk still needs closing.
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS desk_cleanup_attempts integer NOT NULL DEFAULT 0;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS desk_cleanup_failed_at bigint;
