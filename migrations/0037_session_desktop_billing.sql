-- phase: expand
-- A desktop on OpenVibe's own machines is held at OpenVibe.Billing before its desk is leased and settled for the desk
-- time Run metered when it ends (server/sessions/billing.js, RUN_DESKTOP_BILLING, off by default). Amounts are integer
-- nano-USD.
--   billing_max_hour_nano   the most an hour the person approved when they asked for the desktop (their own token);
--                           without it no desktop is placed on a machine that charges
--   billing_state           NULL (nothing asked), quoted (the price and the hold written down before Billing is asked,
--                           so a lost reply or a failed write is asked again with the very same request), held, then
--                           settled | released | refused | free | unresolved (Billing's answer could not be taken as a
--                           receipt; kept for a person to look at, never retried blindly)
--   billing_hour_nano, billing_hold_nano   the quote, fixed before the hold: a later price change never reprices it
--   billing_receipt         Billing's own answer (the hold, the settlement or the release), as it came
--   billing_charged_nano    what Billing says it charged; NULL while unknown
--   billing_retry_at, billing_attempts     a settle or release Billing could not take waits its own turn
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_max_hour_nano bigint;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_state text;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_hold_id text;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_hour_nano bigint;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_hold_nano bigint;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_lease_until bigint;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_receipt jsonb;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_settled_at bigint;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_charged_nano bigint;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_shortfall_nano bigint;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_retry_at bigint NOT NULL DEFAULT 0;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_attempts integer NOT NULL DEFAULT 0;
-- The holds to keep alive (open sessions), soonest lease first, and the ended sessions still to settle, by their turn.
CREATE INDEX IF NOT EXISTS run_sessions_billing_keep ON run_sessions (billing_lease_until, id)
    WHERE billing_state = 'held' AND state <> 'ended';
CREATE INDEX IF NOT EXISTS run_sessions_billing_due ON run_sessions (billing_retry_at, ended_at, id)
    WHERE state = 'ended' AND billing_state IN ('quoted', 'held');
