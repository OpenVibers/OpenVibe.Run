-- phase: expand
-- A desktop on OpenVibe's own machines is held at OpenVibe.Billing before its desk is leased and settled for the desk
-- time Run metered when it ends (server/sessions/billing.js, RUN_DESKTOP_BILLING, off by default). The price and the
-- hold are kept with the session, so a later price change never reprices it. Amounts are integer nano-USD.
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_hold_id text;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_hour_nano bigint;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_hold_nano bigint;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_lease_until bigint;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_settled_at bigint;
ALTER TABLE run_sessions ADD COLUMN IF NOT EXISTS billing_charged_nano bigint;
CREATE INDEX IF NOT EXISTS run_sessions_billing_due ON run_sessions (ended_at, id)
    WHERE state = 'ended' AND billing_hold_id IS NOT NULL AND billing_settled_at IS NULL;
