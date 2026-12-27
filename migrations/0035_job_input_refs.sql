-- phase: expand
-- A job's big inputs may live outside it (server/jobs/input-refs.js): input_refs keeps the scope and the refs of the
-- bytes in the short-lived input store, inputs_removed_ms when Run removed them after the job ended
-- (server/jobs/inputs-end.js). NULL input_refs: the job named none, which is every row before this and every row the
-- previous release writes (the store's own 2 h lifetime removes those bytes).
ALTER TABLE run_jobs ADD COLUMN IF NOT EXISTS input_refs jsonb;
ALTER TABLE run_jobs ADD COLUMN IF NOT EXISTS inputs_removed_ms bigint;
