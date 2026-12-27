-- phase: expand
-- A snapshot belongs to its session: when the session row goes (scoped deletion, account erasure), its snapshots go
-- with it, and a capture that read the session before it was erased can no longer insert a snapshot for it (the
-- insert fails on the missing parent instead of leaving the erased session's owner and task origins behind).
-- Snapshots whose session is already gone, or whose owner is not their session's, are such leftovers: erase them
-- first so the constraint can be added.
DELETE FROM run_session_snapshots sn
    WHERE NOT EXISTS (SELECT 1 FROM run_sessions s WHERE s.id = sn.session_id AND s.owner = sn.owner);
ALTER TABLE run_session_snapshots DROP CONSTRAINT IF EXISTS run_session_snapshots_session_fk;
ALTER TABLE run_session_snapshots ADD CONSTRAINT run_session_snapshots_session_fk
    FOREIGN KEY (session_id) REFERENCES run_sessions(id) ON DELETE CASCADE;
