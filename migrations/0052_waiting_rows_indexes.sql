-- phase: expand
-- Two questions Run asks all day are about the few rows that still wait, and read every finished one to find them (production, 12-28):
--   the event outbox: 95,526 rows read to find 5 waiting, 40 ms, 1.7 million times: 19 hours, 7 % of the whole server's database time;
--   what is placed or running: 189,663 jobs read to find a handful, 32 to 112 ms, 770,000 times.
-- Each index holds only the waiting rows, so it stays tiny whatever the tables grow to.
CREATE INDEX IF NOT EXISTS run_events_outbox_waiting ON run_events_outbox (id) WHERE sent_at IS NULL AND rejected_at IS NULL;
CREATE INDEX IF NOT EXISTS run_jobs_unfinished ON run_jobs (state, node_id) WHERE state IN ('queued', 'placed', 'running');
