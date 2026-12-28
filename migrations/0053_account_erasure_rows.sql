-- phase: expand
-- What an account erasure leaves behind it (server/account-data.js), and for how long.
--
-- run_sessions.erased_at: the erasure ended the session and kept its row only because its money (Billing's hold) or
-- its desk (Bot's lease) was not done yet. The row lost what it said about the person then; once both are done the
-- sweep removes it (or, when Billing's answer needs a person at Run, keeps it without its owner). Null for every other row.
--
-- run_erased_subjects: a deleted account's id for one hour after its erasure, so a job submitted for it under a
-- delegation Run had cached before the erasure (server/network.js, a minute) is refused, never queued for a person who
-- is gone. The same sweep removes the hour-old ones.
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS erased_at bigint;
CREATE INDEX IF NOT EXISTS run_sessions_erased ON run_sessions (id) WHERE erased_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS run_erased_subjects (
    subject    text PRIMARY KEY,      -- user:usr_…
    erased_at  bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS run_erased_subjects_at ON run_erased_subjects (erased_at);
