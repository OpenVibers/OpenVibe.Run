-- phase: expand
-- Scoped deletion's completion records (plan new 53, server/sessions/deletion.js), so a person can see a deletion
-- finished after they closed the page. A record keeps only the scope, the counts and the times: never the ids it
-- named (sessions, tasks, agents, another person), never a session's text. `owner` (user:usr_…) is how the person
-- finds their own; account deletion erases the rows (server/account-data.js), and a record is pruned after 30 days.
CREATE TABLE IF NOT EXISTS run_deletions (
    id text PRIMARY KEY,
    owner text NOT NULL,
    scope text NOT NULL,
    state text NOT NULL DEFAULT 'running',
    revoked jsonb NOT NULL DEFAULT '{}'::jsonb,
    erased jsonb NOT NULL DEFAULT '{}'::jsonb,
    retained jsonb NOT NULL DEFAULT '{}'::jsonb,
    held integer NOT NULL DEFAULT 0,
    complete boolean NOT NULL DEFAULT false,
    started_at bigint NOT NULL,
    completed_at bigint
);
CREATE INDEX IF NOT EXISTS run_deletions_owner_idx ON run_deletions (owner, started_at DESC);
CREATE INDEX IF NOT EXISTS run_deletions_started_idx ON run_deletions (started_at);
