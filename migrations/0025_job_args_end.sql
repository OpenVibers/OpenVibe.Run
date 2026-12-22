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
-- When: only once every worker a frame of the job may sit on has proven the job ended there for good, or that it never had
-- it. Those workers are each one Run sent the frame to (job.sent_to, a list: a retry may send to another worker, and the
-- first one is not forgotten) and the one the job was placed on ('browser-provider' when the row's provider is that
-- adapter, else 'bot' for a node). A row with no job.sent_to list at all was stored by a release from before this one, which
-- sent without writing it: any worker may hold its frame, so it waits for both (run_job_sent_to). Rows Run stores from now
-- on start with an empty list (server/jobs/store.js normalize).
--
-- Proof is the worker's terminal word, never a provisional one: Bot's own cancel of a job its node has not started is
-- `cancelled` at once while the node may still start it ("job_exit still settles it"), so only an end its node's job_exit
-- settled (or one whose frame never left Bot) counts; the provider's end counts with its finish. The poller judges that
-- (server/jobs/poller.js botEnded/providerEnded) and marks it job.worker_ended, a one-shot marker this trigger removes; it
-- answers for the placed worker only. An end Run decided itself (a cancel or a ttl while the job may still run, a failure Run
-- gave up on) answers for none. A job no worker may hold loses the text at once. Any other row is marked
-- job.args_held = [the workers still to answer]; the poller asks each one and removes the text once the list is empty
-- (releaseHeld, store.releaseArgs). job.args_turn is that walk's own place for the row (store.held): it is not the job's.

-- The workers a job's frame may have been sent to: its own list, or both for a row from before this release.
CREATE FUNCTION run_job_sent_to(job jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN jsonb_typeof(job->'sent_to') = 'array' THEN job->'sent_to' ELSE '["bot", "browser-provider"]'::jsonb END
$$;

CREATE FUNCTION run_job_args_end(job jsonb) RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN long.ended IS NULL THEN job - 'args_held' - 'args_turn'
        ELSE jsonb_set(jsonb_set(job - 'args_held' - 'args_turn', '{args}', (job->'args') - long.names), '{args_ended}',
            COALESCE(job->'args_ended', '{}'::jsonb) || long.ended) END
    FROM (SELECT jsonb_object_agg(a.k, jsonb_build_object(
                     'sha256', encode(sha256(convert_to(a.v #>> '{}', 'UTF8')), 'hex'), 'bytes', octet_length(a.v #>> '{}'))) AS ended,
                 array_agg(a.k) AS names
          FROM jsonb_each(CASE WHEN jsonb_typeof(job->'args') = 'object' THEN job->'args' ELSE '{}'::jsonb END) AS a(k, v)
          WHERE jsonb_typeof(a.v) = 'string' AND octet_length(a.v #>> '{}') > 4096) AS long
$$;

CREATE FUNCTION run_job_ended() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    confirmed boolean := COALESCE(NEW.job->>'worker_ended', '') = 'true';
    placed_on text := CASE WHEN NEW.provider = 'browser-provider' THEN 'browser-provider' WHEN NEW.node_id IS NOT NULL THEN 'bot' END;
    workers jsonb := run_job_sent_to(NEW.job);
BEGIN
    NEW.job := NEW.job - 'worker_ended';
    -- A worker's word on a row whose state did not move (it had already ended) changes nothing.
    IF OLD.state IS NOT DISTINCT FROM NEW.state OR NEW.state NOT IN ('succeeded', 'failed', 'cancelled', 'expired') THEN
        RETURN NEW;
    END IF;
    IF placed_on IS NOT NULL AND NOT workers ? placed_on THEN
        workers := workers || to_jsonb(placed_on);
    END IF;
    IF confirmed AND placed_on IS NOT NULL THEN
        workers := workers - placed_on;
    END IF;
    IF workers = '[]'::jsonb OR run_job_args_end(NEW.job) IS NOT DISTINCT FROM (NEW.job - 'args_held' - 'args_turn') THEN
        NEW.job := run_job_args_end(NEW.job);
    ELSE
        NEW.job := jsonb_set(NEW.job, '{args_held}', workers);
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER run_job_ended BEFORE UPDATE ON run_jobs FOR EACH ROW
    WHEN ((NEW.state IN ('succeeded', 'failed', 'cancelled', 'expired') AND OLD.state IS DISTINCT FROM NEW.state)
          OR NEW.job ? 'worker_ended')
    EXECUTE FUNCTION run_job_ended();

-- The rows still holding their text, in the order the poller asks about them (store.held): a row not yet asked sits at
-- the time it ended, one asked sits at the newest end that tick could see, so whatever becomes askable later queues
-- behind it. Few rows, and only until their workers answer.
CREATE INDEX run_jobs_args_held ON run_jobs ((COALESCE((job->>'args_turn')::bigint, updated_at)), id) WHERE job ? 'args_held';
