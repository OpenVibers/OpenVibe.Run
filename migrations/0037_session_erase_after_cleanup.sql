-- phase: expand
-- Scoped deletion (server/sessions/deletion.js): a session its person deleted while Bot may still hold its desk keeps
-- its row until the desk cleanup has run; this says when the deletion asked, so the cleanup sweep erases it then.
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS erase_after_cleanup bigint;
