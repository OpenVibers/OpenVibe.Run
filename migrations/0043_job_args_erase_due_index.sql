-- phase: expand
-- no-transaction
-- The ended jobs of deleted accounts whose arguments are still in the row (server/jobs/args-end.js eraseDeleted()). Built
-- beside the table's own work, from the row's own columns: the arguments are never read for it.
CREATE INDEX CONCURRENTLY IF NOT EXISTS run_jobs_args_erase_due ON run_jobs (id)
    WHERE requester = 'user:deleted' AND args_ended IS DISTINCT FROM '"erased"'::jsonb
      AND state IN ('succeeded', 'failed', 'cancelled', 'expired');
