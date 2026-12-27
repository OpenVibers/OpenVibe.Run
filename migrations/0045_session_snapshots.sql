-- phase: expand
-- Durable session snapshots (E2): what a restore needs to open the same kind of desk again, with the
-- person's saved sign-ins (run_actor_profiles) from the moment of capture. The desk itself stays on Bot's
-- machine; the snapshot is Run's record, in its own database, so it survives the desk and the machine.
CREATE TABLE IF NOT EXISTS run_session_snapshots (
    id text PRIMARY KEY,
    session_id text NOT NULL,
    owner text NOT NULL,
    kind text NOT NULL,
    template text NOT NULL,
    actor_id text,
    width integer NOT NULL,
    height integer NOT NULL,
    ttl_s integer NOT NULL,
    idle_s integer NOT NULL,
    requirements jsonb,
    machine_asked text,
    compute_pool text,
    machine_id text,
    desk text,
    profile_updated_at bigint,
    timeline_last_id bigint,
    created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS run_session_snapshots_session ON run_session_snapshots (session_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS run_session_snapshots_owner ON run_session_snapshots (owner, created_at DESC);
