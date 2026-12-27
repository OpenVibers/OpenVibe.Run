-- phase: expand
-- A job may wait for its start time (server/jobs/start-waits.js): it is held in a durable time wait from
-- openvibe-sdk/events createPgWaits, whose table is event_waits exactly as waitsSchema() writes it (a test holds the
-- two equal). held_by_wait is the wait that holds a queued job back from placement; the wait's end clears it in its own
-- transaction. starts_ms is the start the job was created with, from which its ttl_ms counts. Both are NULL on every
-- row before this and every row the previous release writes: those jobs are placed at once, as they were.
CREATE TABLE IF NOT EXISTS event_waits (
    id          text PRIMARY KEY,
    owner       text NOT NULL,
    ref         text,
    kind        text NOT NULL,
    topic       text,
    from_ms     bigint,
    filter      jsonb NOT NULL DEFAULT '{}',
    deadline_ms bigint NOT NULL,
    on_timeout  text,
    line        text NOT NULL,
    status      text NOT NULL DEFAULT 'waiting',
    woken_by    jsonb,
    created_at  bigint NOT NULL,
    updated_at  bigint NOT NULL,
    finished_at bigint,
    lease_until bigint,
    deliveries  integer NOT NULL DEFAULT 0,
    acked_at    bigint
);
CREATE INDEX IF NOT EXISTS event_waits_topic ON event_waits (split_part(topic, '.', 1)) WHERE status = 'waiting' AND topic IS NOT NULL;
CREATE INDEX IF NOT EXISTS event_waits_due ON event_waits (deadline_ms) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS event_waits_owner ON event_waits (owner, created_at) WHERE status = 'waiting';
CREATE INDEX IF NOT EXISTS event_waits_unacked ON event_waits (lease_until) WHERE status <> 'waiting' AND acked_at IS NULL;
ALTER TABLE event_waits ADD COLUMN IF NOT EXISTS http jsonb;
ALTER TABLE event_waits ADD COLUMN IF NOT EXISTS next_check_ms bigint;
ALTER TABLE event_waits ADD COLUMN IF NOT EXISTS checks integer NOT NULL DEFAULT 0;
ALTER TABLE event_waits ADD COLUMN IF NOT EXISTS last_check jsonb;
CREATE INDEX IF NOT EXISTS event_waits_check ON event_waits (next_check_ms) WHERE status = 'waiting' AND kind = 'http';
ALTER TABLE run_jobs ADD COLUMN IF NOT EXISTS held_by_wait text;
ALTER TABLE run_jobs ADD COLUMN IF NOT EXISTS starts_ms bigint;
