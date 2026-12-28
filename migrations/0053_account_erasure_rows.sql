-- phase: expand
-- What an account erasure leaves behind it (server/account-data.js), and for how long.
--
-- run_sessions.erased_at: the erasure ended the session and kept its row only because its money (Billing's hold) or
-- its desk (Bot's lease) was not done yet, or because Billing left its settle unresolved (its answer is the money
-- record). The row lost what it said about the person then, and its owner once only its money is left; once both are
-- done the sweep removes it, never an unresolved one. Null for every other row.
--
-- run_erased_subjects: a deleted account's id for two hours after its erasure, so a job submitted for it under a
-- delegation Run had cached before the erasure (server/network.js, a minute) is refused, never queued for a person who
-- is gone, and a session opened or a sign-in saved for them with a sign-in Run still takes (an hour and 30 s) is too.
-- The same sweep removes the ones older than two hours (server/jobs/erased-subjects.js KEEP_MS).
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS erased_at bigint;
CREATE INDEX IF NOT EXISTS run_sessions_erased ON run_sessions (id) WHERE erased_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS run_erased_subjects (
    subject    text PRIMARY KEY,      -- user:usr_…
    erased_at  bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS run_erased_subjects_at ON run_erased_subjects (erased_at);
