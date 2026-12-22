-- phase: expand
-- A job's long text arguments leave its row once the job has ended for certain. Until 2026-12-22 every row kept them for
-- good: a caption job carries 10 s of a stream's sound (~420 KB), 60,000 of them a week, 54 GB in this table and people's
-- voices with no end date. Rows that ended before this are not touched here.
--
-- Where they go: each text argument over 4096 bytes leaves job.args, and job.args_ended keeps its SHA-256 and size under the
-- same name ({ "<name>": { "sha256", "bytes" } }). The hash sits beside args, never in place of the value, so an argument a
-- caller sent as an object that happens to look like one can never be taken for the text it hashes: a repeat of the request
-- is compared on args and args_ended apart (server/jobs/ended-args.js, the same limit).
--
-- When: as the row reaches an end state, unless Run ended it while a frame it sent may sit on a worker that never answered
-- for it (job.sent_to set and no node recorded: a queued job cancelled, failed or expired while or after its send was in
-- flight). Such a row is only marked job.args_held; the poller removes the text once that worker says the job ended or
-- that it never had it (server/jobs/poller.js, releaseHeld).
CREATE FUNCTION run_job_args_end(job jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN long.ended IS NULL THEN job - 'args_held'
        ELSE jsonb_set(jsonb_set(job - 'args_held', '{args}', (job->'args') - long.names), '{args_ended}',
            COALESCE(job->'args_ended', '{}'::jsonb) || long.ended) END
    FROM (SELECT jsonb_object_agg(a.k, jsonb_build_object(
                     'sha256', encode(sha256(convert_to(a.v #>> '{}', 'UTF8')), 'hex'), 'bytes', octet_length(a.v #>> '{}'))) AS ended,
                 array_agg(a.k) AS names
          FROM jsonb_each(CASE WHEN jsonb_typeof(job->'args') = 'object' THEN job->'args' ELSE '{}'::jsonb END) AS a(k, v)
          WHERE jsonb_typeof(a.v) = 'string' AND octet_length(a.v #>> '{}') > 4096) AS long
$$;

CREATE FUNCTION run_job_ended() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.node_id IS NULL AND NEW.job ? 'sent_to' THEN
        IF run_job_args_end(NEW.job) IS DISTINCT FROM (NEW.job - 'args_held') THEN
            NEW.job := NEW.job || '{"args_held": true}'::jsonb;
        END IF;
    ELSE
        NEW.job := run_job_args_end(NEW.job);
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER run_job_ended BEFORE UPDATE ON run_jobs FOR EACH ROW
    WHEN (NEW.state IN ('succeeded', 'failed', 'cancelled', 'expired') AND OLD.state IS DISTINCT FROM NEW.state)
    EXECUTE FUNCTION run_job_ended();

-- The rows still holding their text: few, and only until their worker answers.
CREATE INDEX run_jobs_args_held ON run_jobs (updated_at) WHERE job ? 'args_held';
