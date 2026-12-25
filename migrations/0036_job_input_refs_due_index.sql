-- phase: expand
-- no-transaction
-- The ended jobs whose input bytes Run still has to remove (server/jobs/inputs-end.js), in its order.
CREATE INDEX CONCURRENTLY IF NOT EXISTS run_jobs_inputs_due ON run_jobs (updated_at, id)
    WHERE input_refs IS NOT NULL AND inputs_removed_ms IS NULL AND state IN ('succeeded', 'failed', 'cancelled', 'expired');
