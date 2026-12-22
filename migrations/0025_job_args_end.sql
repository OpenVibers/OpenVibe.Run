-- phase: expand
-- A job's long text arguments leave its row when the job ends. Until 2026-12-22 every row kept them for good: a caption
-- job carries 10 s of a stream's sound (~420 KB), 60,000 of them a week, 54 GB in this table and people's voices with no
-- end date. What stays is the text's SHA-256 and size ({ "ended": { "sha256", "bytes" } }), which is what a repeat of the
-- same request is compared on (server/jobs/ended-args.js, the same limit). Rows that ended before this are not touched here.
CREATE FUNCTION run_job_ended() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.job := jsonb_set(NEW.job, '{args}', (
        SELECT jsonb_object_agg(a.k, CASE
            WHEN jsonb_typeof(a.v) = 'string' AND octet_length(a.v #>> '{}') > 4096 THEN jsonb_build_object('ended', jsonb_build_object(
                'sha256', encode(sha256(convert_to(a.v #>> '{}', 'UTF8')), 'hex'), 'bytes', octet_length(a.v #>> '{}')))
            ELSE a.v END)
        FROM jsonb_each(NEW.job->'args') AS a(k, v)));
    RETURN NEW;
END $$;
CREATE TRIGGER run_job_ended BEFORE UPDATE ON run_jobs FOR EACH ROW
    WHEN (NEW.state IN ('succeeded', 'failed', 'cancelled', 'expired') AND OLD.state IS DISTINCT FROM NEW.state
        AND jsonb_typeof(NEW.job->'args') = 'object' AND NEW.job->'args' <> '{}'::jsonb)
    EXECUTE FUNCTION run_job_ended();
