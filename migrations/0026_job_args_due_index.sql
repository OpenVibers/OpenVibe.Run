-- phase: expand
-- no-transaction
-- The rows whose long arguments the sweep still has to look at (server/jobs/args-end.js), in its order. Built beside the
-- table's own work, and from the row's own columns: the texts are never read for it.
CREATE INDEX CONCURRENTLY IF NOT EXISTS run_jobs_args_due ON run_jobs (updated_at, id)
    WHERE args_ended IS NULL AND state IN ('succeeded', 'failed', 'cancelled', 'expired');
