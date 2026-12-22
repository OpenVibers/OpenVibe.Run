-- phase: expand
-- An ended job's long text arguments leave its row after some hours (server/jobs/args-end.js): args_ended keeps the SHA-256
-- and size of each under its name. NULL: not looked at yet, which is what every row before this is and what the previous
-- release writes.
ALTER TABLE run_jobs ADD COLUMN args_ended jsonb;

-- The rows still to look at, in the sweep's order. Built from the row's own columns: the texts are never read for it.
CREATE INDEX run_jobs_args_due ON run_jobs (updated_at, id)
    WHERE args_ended IS NULL AND state IN ('succeeded', 'failed', 'cancelled', 'expired');

-- The removed texts' room is used again only after a vacuum. By default one waits until a fifth of the table is dead, about
-- 11 GB here; at 1 % the sweep's own room comes back the same day.
ALTER TABLE run_jobs SET (toast.autovacuum_vacuum_scale_factor = 0.01);
