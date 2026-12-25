'use strict';
/**
 * A job's long text arguments leave its row some hours after the job ended (migrations/0025_job_args_end.sql). Until
 * 2026-12-22 every row kept them for good: a caption job carries 10 s of a stream's sound (~420 KB), about 60,000 of them
 * a week, 54 GB in this table and people's voices with no end date.
 *
 * When: KEEP_MS after the row last changed, and KEEP_MS after the job's own ttl ran out. Nothing reads an ended job's
 * arguments again: a frame is only ever
 * built from a queued row (server/jobs/poller.js), and the mirror, a cancel and the ttl sweep never touch args. So there is
 * no need to ask any worker first, and an end that is settled late still finds everything it uses in the row.
 *
 * What stays: args_ended keeps the SHA-256 and size of each text under its name, so a repeat of the request is still the
 * same request (identity below). '{}' means nothing in the row was long; NULL, that it has not been looked at.
 *
 * Jobs created before SINCE are left alone by this sweep, whatever touches their row later; only the one-off
 * scripts/backfill-args-end.js, which an operator runs by hand, takes them, through this same statement (`before`). A
 * person's export of their jobs shows the hashes in args_ended once the texts are gone (server/account-data.js).
 */
const { createHash } = require('crypto');
const { looksLikeRef } = require('./input-refs');

const LONG_BYTES = 4096;
const KEEP_MS = 6 * 3600_000;
const SINCE = Date.UTC(2026, 11, 22, 13);
const BATCH = 50;          // ~20 MB of sound read at a time
const EVERY_MS = 10 * 60_000;

const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const digest = (v) => ({ sha256: createHash('sha256').update(v, 'utf8').digest('hex'), bytes: Buffer.byteLength(v, 'utf8') });

/**
 * What two requests' args are compared on: a long text by its hash and size, whether the row still holds it or only
 * `ended` (the row's args_ended) does; an input ref (server/jobs/input-refs.js) by its bytes' hash, size and type,
 * never the ref, so the same sound put again under a new ref (a retry, an equal piece) is the same request, as it was
 * when the sound travelled in the job; anything else as itself. Each value is typed, so an argument a caller sent as an
 * object shaped like a digest is never taken for the text it describes. `out` has no prototype, so an argument named
 * __proto__ is a key like any other rather than vanishing from the comparison.
 */
function identity(args, ended = null) {
    if (!isObject(args)) return args ?? {};
    const out = Object.create(null);
    for (const [k, v] of Object.entries(args)) {
        out[k] = looksLikeRef(v) ? { input: { sha256: v.sha256, bytes: v.bytes, type: v.type } }
            : typeof v === 'string' && Buffer.byteLength(v, 'utf8') > LONG_BYTES ? { text: digest(v) } : { json: v };
    }
    if (isObject(ended)) for (const [k, d] of Object.entries(ended)) out[k] = { text: { sha256: d.sha256, bytes: Number(d.bytes) } };
    return out;
}

const SWEEP = `
    WITH due AS MATERIALIZED (
        SELECT id, job FROM run_jobs
        WHERE args_ended IS NULL AND state IN ('succeeded', 'failed', 'cancelled', 'expired') AND updated_at >= $1 AND updated_at <= $2
          AND created_at >= $1 AND created_at < $4 AND created_at + COALESCE((job->>'ttl_ms')::bigint, 86400000) <= $2
        ORDER BY updated_at, id LIMIT $3 FOR UPDATE SKIP LOCKED
    ), cut AS (
        SELECT due.id, array_agg(a.k) FILTER (WHERE a.k IS NOT NULL) AS names,
               COALESCE(jsonb_object_agg(a.k, jsonb_build_object('sha256', encode(sha256(convert_to(a.v #>> '{}', 'UTF8')), 'hex'),
                   'bytes', octet_length(a.v #>> '{}'))) FILTER (WHERE a.k IS NOT NULL), '{}'::jsonb) AS ended
        FROM due LEFT JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(due.job->'args') = 'object' THEN due.job->'args' ELSE '{}'::jsonb END) AS a(k, v)
             ON jsonb_typeof(a.v) = 'string' AND octet_length(a.v #>> '{}') > ${LONG_BYTES}
        GROUP BY due.id
    )
    UPDATE run_jobs r SET args_ended = cut.ended,
           job = CASE WHEN cut.names IS NULL THEN r.job ELSE jsonb_set(r.job, '{args}', (r.job->'args') - cut.names) END
    FROM cut WHERE r.id = cut.id RETURNING r.id`;

/**
 * Every due row created in [since, before), a batch per statement, oldest first; at most `batches` of them in one go.
 * → rows looked at
 */
async function sweep(db, { now = Date.now(), since = SINCE, before = Number.MAX_SAFE_INTEGER, batch = BATCH, batches = 400 } = {}) {
    let rows = 0;
    for (let i = 0; i < batches; i++) {
        const done = await db.many(SWEEP, [since, now - KEEP_MS, batch, before]);
        rows += done.length;
        if (done.length < batch) break;
    }
    return rows;
}

/** The sweep every ten minutes, never two at once. → its timer, for clearInterval */
function start(db, { log = console } = {}) {
    let running = false;
    const timer = setInterval(async () => {
        if (running) return;
        running = true;
        try { await sweep(db); } catch (e) { log.warn(`[Run] ended jobs' arguments: ${e.code || e.message}`); }
        running = false;
    }, EVERY_MS);
    if (timer.unref) timer.unref();
    return timer;
}

module.exports = { identity, sweep, start, LONG_BYTES, KEEP_MS, SINCE };
