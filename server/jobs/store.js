'use strict';

/**
 * run_jobs (migrations/0001_jobs.sql): Run's own record of a job — the API, the placement and the project
 * scope (plan T14 R1). Bot owns the node link and the per-second metering, and Run never holds a Billing
 * token.
 *
 *   queued      stored, waiting for a node
 *   placed      sent to a node as platform.job@1, not yet started
 *   running     the node sent job_started
 *   succeeded / failed / cancelled / expired   one end state, from job_exit / the API's cancel / the ttl
 *
 * The `job` jsonb is the job record: the platform.job@1 body Run sends to the node (id, class, args,
 * ttl_ms, limits, net, inputs) plus the fields platform.job@1 has no place for and 0001_jobs.sql has no
 * column for — `requirements` (platform.workload-requirements@1, required by run.job-read-result@1 and by
 * placement), `placed_at` (timings.placed_at) and `cancel_requested` (a cancel of a placed or running job,
 * which the dispatcher bridge turns into a job_cancel in plan T14 step 6), `sent_to` (the workers a frame was sent
 * to, written before each send and empty from the start: see markSending) and, once a job has ended, `args_ended` /
 * `args_held` / `args_turn` (its long text arguments: migrations/0025_job_args_end.sql). server/dispatch/index.js assembles the frame from the
 * platform.job@1 keys alone and validates it before anything is sent.
 *
 * The store is row access only: every state change happens inside the caller's transaction, so the
 * run.job.* event (server/jobs/events.js) exists if and only if the change committed.
 */
const contracts = require('openvibe-contracts');
const { argsOf } = require('./ended-args');
const { fail, iso, readCursor, cursorOf, requirementsDefault, newJobId } = require('../util');

// Run's own error code per platform.job-frame@1 job_exit reason (run.job-read-result@1 $defs.error).
const ERROR_OF_EXIT = {
    limit: 'run.job.limit',
    stopped: 'run.job.stopped',
    failed: 'run.job.worker_failed',
    ttl: 'run.job.ttl',
    exited: 'run.job.exit_nonzero',
    cancelled: null,
};
const END_STATES = ['succeeded', 'failed', 'cancelled', 'expired'];
const isEndState = (state) => END_STATES.includes(state);

// The keys of platform.job@1 — the frame body of the job, and nothing Run keeps beside it.
const FRAME_KEYS = ['id', 'class', 'artifact', 'args', 'ttl_ms', 'limits', 'net', 'inputs'];

/** The platform.job@1 body a node is sent: the job record's own platform keys (build with this, not a spread). */
function frameOf(record) {
    const out = {};
    for (const k of FRAME_KEYS) if (record && record[k] !== undefined) out[k] = record[k];
    return out;
}

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/** Canonical JSON (keys sorted): two requests that differ only in key order are the same request. */
function canonical(v) {
    if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
    return JSON.stringify(v === undefined ? null : v);
}

/** The comparable part of a request / a stored row: an idempotent repeat is judged on exactly this. */
function recordOf(row) {
    const job = obj(row.job);
    // An ended job keeps only a long text's hash (job.args_ended): compared beside args, never as one of its values.
    const { args, ended } = argsOf(job);
    return {
        class: row.class,
        artifact: job.artifact ?? null,
        args,
        args_ended: ended,
        inputs: job.inputs ?? [],
        limits: job.limits,
        ttl_ms: Number(row.ttl_ms),
        egress: job.net ?? 'none',
        requirements: job.requirements ?? requirementsDefault(row.class),
        // A pinned machine (Codes C9c): part of what an idempotent repeat is compared on, so a repeat that adds or
        // drops the pin with the same key is a different request, never silently the first job.
        node: job.node ?? null,
    };
}

/**
 * Normalize a validated run.job-create-request@1 body into the row to store: defaults filled (args {},
 * inputs [], egress none, requirements the contract's default, ttl_ms limits.wall_ms + 600000), the id
 * minted by Run (job_<ULID>; Run owns run.job.* and passes it to Bot unchanged).
 */
function normalize(body, { projectId, requester, via = null, idempotencyKey, now }) {
    const job = {
        id: newJobId(now),
        class: body.class,
        ...(body.artifact ? { artifact: body.artifact } : {}),
        args: body.args || {},
        ttl_ms: body.ttl_ms != null ? body.ttl_ms : body.limits.wall_ms + 600_000,   // the contract's default
        limits: body.limits,
        net: body.egress || 'none',
        inputs: body.inputs || [],
        requirements: body.requirements || requirementsDefault(body.class),
        // The machine the caller pinned (Codes C9c): kept on the job record, never in the platform.job@1 frame.
        ...(body.node ? { node: body.node } : {}),
        // No frame has left Run yet (markSending adds each worker before its send). A row without this list was stored
        // by an earlier release that sent without writing it, so its end waits for every worker (0025 run_job_sent_to).
        sent_to: [],
    };
    // The platform.job@1 body the node will be sent (frameOf drops requirements — platform.job@1 has no
    // field for it), validated here once so a node can never be handed something off-contract.
    contracts.assertValid('platform.job@1', frameOf(job));
    return {
        id: job.id,
        project_id: projectId,
        requester,
        via,
        idempotency_key: idempotencyKey,
        class: job.class,
        job,
        ttl_ms: job.ttl_ms,
        state: 'queued',
        created_at: now,
        updated_at: now,
        wall_ms: 0,
        usage_read: 0,
    };
}

/** Insert a new job. The same (project_id, idempotency_key) already there returns that row, created:false. */
async function put(db, row) {
    const inserted = await db.maybe(
        `INSERT INTO run_jobs (id, project_id, requester, via, idempotency_key, class, job, ttl_ms, state, created_at, updated_at, wall_ms, usage_read)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (project_id, idempotency_key) DO NOTHING
         RETURNING *`,
        [row.id, row.project_id, row.requester, row.via, row.idempotency_key, row.class, JSON.stringify(row.job), row.ttl_ms, row.state, row.created_at, row.updated_at, row.wall_ms, row.usage_read]);
    if (inserted) return { row: inserted, created: true };
    const existing = await db.maybe('SELECT * FROM run_jobs WHERE project_id = $1 AND idempotency_key = $2', [row.project_id, row.idempotency_key]);
    if (!existing) throw new Error('run_jobs: the insert conflicted but no row is visible');   // only a crashed transaction does this
    return { row: existing, created: false };
}

/**
 * Create a job from a validated run.job-create-request@1 body (plan T14 R1: the dispatcher bridge mints
 * the job id in Run, not in Bot). A repeat of the same idempotency_key with the same body returns the
 * first job (created:false); with a different body it is 409 run.idempotency.conflict.
 *
 * The unique index is permanent: a key is spent for its project for good, where run.job-create-request@1
 * promises the first-job answer "within 24 h". The 24 h window is not implemented on this table (the
 * index is never relaxed), and answering a repeat with the first job forever is the safe direction — it
 * can never run the work twice — so a key older than 24 h answers the same way rather than being
 * recycled. A caller that reuses a key for different work is refused, not silently served.
 *
 * A delegated submit (via set: a first-party service acting for a person in the project) is answered the
 * first job only when that job is the same person's through the same service: a key another requester spent
 * is 409 without naming the job, so a delegated caller never learns of work it did not start.
 */
async function mint(db, body, { projectId, requester, via = null, idempotencyKey, now }) {
    const row = normalize(body, { projectId, requester, via, idempotencyKey, now });
    const out = await put(db, row);
    if (out.created) return out;
    if ((via || out.row.via) && (out.row.requester !== requester || (out.row.via || null) !== via)) {
        fail(409, 'run.idempotency.conflict', `idempotency_key ${idempotencyKey} was already used in this project`);
    }
    if (canonical(recordOf(out.row)) !== canonical(recordOf(row))) {
        fail(409, 'run.idempotency.conflict', `idempotency_key ${idempotencyKey} was first used by ${out.row.id} with a different body`);
    }
    return out;
}

/** Project-scoped get: null when the job does not exist or belongs to another project (→ 404, never 403). */
const get = (db, id, projectId = null) => db.maybe(`SELECT * FROM run_jobs WHERE id = $1${projectId ? ' AND project_id = $2' : ''}`, projectId ? [id, projectId] : [id]);

/** Several jobs by id (a race's child runs); the caller maps them by id, and an absent one is simply not in the result. */
const getMany = (db, ids) => (ids && ids.length
    ? db.many('SELECT * FROM run_jobs WHERE id = ANY($1::text[])', [ids])
    : Promise.resolve([]));

/** A delegated caller's get: the job only if it is this project's, this person's, through this service (else null → 404). */
const getOwn = (db, id, { projectId, requester, via }) => db.maybe(
    'SELECT * FROM run_jobs WHERE id = $1 AND project_id = $2 AND requester = $3 AND via = $4', [id, projectId, requester, via]);

/** One page, newest first, keyset cursor (created_at, id) → { rows, nextCursor }. */
async function page(db, where, values, limit, cursor) {
    const conds = [...where];
    const params = [...values];
    if (cursor) {
        params.push(cursor.at, cursor.id);
        conds.push(`(created_at < $${params.length - 1} OR (created_at = $${params.length - 1} AND id < $${params.length}))`);
    }
    params.push(limit + 1);
    const rows = await db.many(`SELECT * FROM run_jobs${conds.length ? ` WHERE ${conds.join(' AND ')}` : ''} ORDER BY created_at DESC, id DESC LIMIT $${params.length}`, params);
    const more = rows.length > limit;
    const out = more ? rows.slice(0, limit) : rows;
    return { rows: out, nextCursor: more && out.length ? cursorOf(out[out.length - 1]) : null };
}

/** The token project's jobs: GET /api/v1/jobs (run.job.list). */
function list(db, projectId, { state = null, limit = 50, cursor = null } = {}) {
    const where = ['project_id = $1'];
    const values = [projectId];
    if (state) { values.push(state); where.push(`state = $${values.length}`); }
    return page(db, where, values, limit, cursor ? readCursor(cursor) : null);
}

/**
 * The dispatcher bridge's three reads (plan T14 step 6, server/jobs/poller.js). Row access only: every
 * state change happens in the poller's transaction, so the run.job.* event exists if and only if it
 * committed. No migration adds a state index (0001_jobs.sql is the final schema), so each is a plain scan
 * of a small table; the poller bounds how much of it one tick takes.
 */

/** Jobs still waiting for a node, oldest first: what the poller places and sends. */
const waiting = (db, limit) => db.many(`SELECT * FROM run_jobs WHERE state = 'queued' ORDER BY created_at, id LIMIT $1`, [limit]);

/** Jobs a node may hold — placed or running — oldest first: what the poller mirrors from Bot. */
const active = (db, limit) => db.many(`SELECT * FROM run_jobs WHERE state IN ('placed', 'running') ORDER BY created_at, id LIMIT $1`, [limit]);

/** Jobs whose lifetime ran out (created_at + ttl_ms <= at) and that have not ended, oldest first: the sweeper. */
const dueTtl = (db, at, limit = 500) => db.many(`SELECT * FROM run_jobs WHERE state IN ('queued', 'placed', 'running') AND created_at + ttl_ms <= $1 ORDER BY created_at, id LIMIT $2`, [at, limit]);

/**
 * The send fence (placement): before a frame leaves Run, the queued row adds the worker it goes to to job.sent_to (a list:
 * a send retried on another worker keeps the first one there, since that frame may have landed too), and a row that is no
 * longer queued is not sent. So a job that ends either never left Run (its long args go at once) or names every worker that
 * may hold it (they stay, job.args_held, until each one answers for the job: migrations/0025_job_args_end.sql,
 * server/jobs/poller.js releaseHeld). → the row, or null (not queued any more).
 */
const markSending = (db, id, worker) => db.maybe(
    `UPDATE run_jobs SET job = jsonb_set(job, '{sent_to}', CASE
         WHEN run_job_sent_to(job) ? $2::text THEN run_job_sent_to(job)
         ELSE run_job_sent_to(job) || to_jsonb($2::text) END)
     WHERE id = $1 AND state = 'queued' RETURNING *`,
    [id, worker]);

/**
 * Ended jobs still holding their long args that ended at or before `before`, the next `limit` in their turn: a row not
 * asked about yet by its end (updated_at), one already asked by job.args_turn, which the poller sets when it asks (heldTurn)
 * to the `before` of that tick. So a row just asked goes behind every row that tick could already see and ahead of every
 * row that becomes askable later: rows that keep arriving can never keep an older one from its next turn, and each row
 * is asked again within (rows askable then) / limit ticks.
 */
const held = (db, before, limit) => db.many(
    `SELECT * FROM run_jobs WHERE job ? 'args_held' AND updated_at <= $1
     ORDER BY COALESCE((job->>'args_turn')::bigint, updated_at), id LIMIT $2`, [before, limit]);

/** The poller asked about a held row at the tick whose horizon was `turn` (held): it waits behind what that tick saw. */
const heldTurn = (db, id, turn) => db.maybe(
    `UPDATE run_jobs SET job = jsonb_set(job, '{args_turn}', to_jsonb($2::bigint)) WHERE id = $1 AND job ? 'args_held' RETURNING id`,
    [id, turn]);

/**
 * `worker` answered for an ended job (it ended there, or it never had it): it leaves job.args_held, and once no worker is
 * left the long args leave the row (the migration's own function). → the row, or null (that worker was not waited on).
 */
const releaseArgs = (db, id, worker) => db.maybe(
    `UPDATE run_jobs SET job = CASE WHEN (job->'args_held') - $2::text = '[]'::jsonb THEN run_job_args_end(job)
                                    ELSE jsonb_set(job, '{args_held}', (job->'args_held') - $2::text) END
     WHERE id = $1 AND jsonb_typeof(job->'args_held') = 'array' AND job->'args_held' ? $2::text
       AND state IN ('succeeded', 'failed', 'cancelled', 'expired') RETURNING *`, [id, worker]);

/** Every project's jobs: GET /api/v1/admin/jobs (run.job.admin); project_id narrows it. */
function adminList(db, { project_id: projectId = null, state = null, limit = 50, cursor = null } = {}) {
    const where = [];
    const values = [];
    if (projectId) { values.push(projectId); where.push(`project_id = $${values.length}`); }
    if (state) { values.push(state); where.push(`state = $${values.length}`); }
    return page(db, where, values, limit, cursor ? readCursor(cursor) : null);
}

/**
 * Cancel one job (POST /api/v1/jobs/:id/cancel, run.job.cancel). A queued job was never sent anywhere:
 * cancelled now. A placed or running job may be on a node this instant (Run marked it placed as soon as
 * Bot took the frame, before the node's job_started arrived), so it is only marked cancel_requested: the
 * dispatcher bridge sends job_cancel and the job reaches `cancelled` when Bot reports it (plan T14 step 6,
 * job_exit reason cancelled). An ended job changes nothing.
 * → { row, cancelled, cancelRequested } — cancelled means the row moved to 'cancelled' now.
 */
async function cancel(db, id, projectId, at) {
    const moved = await db.maybe(
        `UPDATE run_jobs SET state = 'cancelled', updated_at = $3, finished_ms = $3
         WHERE id = $1 AND project_id = $2 AND state = 'queued' RETURNING *`,
        [id, projectId, at]);
    if (moved) return { row: moved, cancelled: true, cancelRequested: false };
    const asked = await db.maybe(
        `UPDATE run_jobs SET job = jsonb_set(job, '{cancel_requested}', 'true'::jsonb), updated_at = $3
         WHERE id = $1 AND project_id = $2 AND state IN ('placed', 'running')
           AND job->>'cancel_requested' IS DISTINCT FROM 'true' RETURNING *`,
        [id, projectId, at]);
    if (asked) return { row: asked, cancelled: false, cancelRequested: true };
    return { row: await get(db, id, projectId), cancelled: false, cancelRequested: false };
}

/**
 * Copy what Bot answers for a job (plan T14 step 6, R1c): state, placement, timings, exit, result and the
 * metered wall clock. Run keeps its own job record otherwise untouched; the first placement stamps
 * placed_at, which run.job-read-result@1 requires from `placed` on. An end state copied here with its job_exit
 * (exit_reason or finished_at) is the placed worker's terminal word (job.worker_ended: migrations/0025_job_args_end.sql);
 * one without (Bot's cancel of a job its node has not started) is not. → the row, or null.
 */
async function mirror(db, id, bot = {}, at) {
    const placed = bot.node_id ? at : null;
    // Bot's answer moves the row only into a state the row can back: an end state never changes (the answer
    // of a job the API cancelled or the ttl swept while the poll was in flight cannot revive it), Run's
    // requirements (run.job-read-result@1: a placement for placed/running/succeeded, started_at for running)
    // decide the rest, and an answer missing them leaves the state as it is.
    return db.maybe(
        `UPDATE run_jobs SET
             state = CASE
                 WHEN state IN ('succeeded', 'failed', 'cancelled', 'expired') THEN state
                 WHEN $2::text IS NULL THEN state
                 WHEN $2::text IN ('placed', 'running', 'succeeded') AND COALESCE($3, node_id) IS NULL THEN state
                 WHEN $2::text = 'running' AND COALESCE($6, started_ms) IS NULL THEN state
                 ELSE $2::text END,
             node_id = COALESCE($3, node_id),
             provider = COALESCE($4, provider),
             region = COALESCE($5, region),
             started_ms = COALESCE($6, started_ms),
             finished_ms = COALESCE($7, finished_ms),
             exit_reason = COALESCE($8, exit_reason),
             exit_code = COALESCE($9, exit_code),
             result = COALESCE($10, result),
             wall_ms = GREATEST(wall_ms, COALESCE($11, 0)),
             usage_read = GREATEST(usage_read, COALESCE($12, 0)),
             job = CASE WHEN $13::bigint IS NULL OR job ? 'placed_at' THEN job
                        ELSE jsonb_set(job, '{placed_at}', to_jsonb($13::bigint)) END
                   || CASE WHEN $2::text IN ('succeeded', 'failed', 'cancelled', 'expired') AND ($7::bigint IS NOT NULL OR $8::text IS NOT NULL)
                           THEN '{"worker_ended": true}'::jsonb ELSE '{}'::jsonb END,
             placement_line = COALESCE($15, placement_line),
             placement_option_key = COALESCE($16, placement_option_key),
             placement_step_kind = COALESCE($17, placement_step_kind),
             placement_explain = COALESCE($18::jsonb, placement_explain),
             updated_at = $14
         WHERE id = $1 RETURNING *`,
        [id, bot.state ?? null, bot.node_id ?? null, bot.provider ?? null, bot.region ?? null, bot.started_ms ?? null,
            bot.finished_at ?? null, bot.exit_reason ?? null, bot.exit_code ?? null,
            bot.result === undefined || bot.result === null ? null : JSON.stringify(bot.result),
            bot.wall_ms ?? null, bot.usage_read ?? null, placed, at,
            bot.placement_line ?? null, bot.placement_option_key ?? null, bot.placement_step_kind ?? null,
            bot.placement_explain === undefined || bot.placement_explain === null ? null : JSON.stringify(bot.placement_explain)]);
}

/**
 * Reach an end state (the API's cancel uses cancel(), the ttl sweeper and the dispatcher bridge use this).
 * The first settlement wins; a second is a no-op (changed:false), so the run.job.* event of a state is
 * enqueued once. `exit` is the platform.job-frame@1 job_exit reason, `code` its exit status; the error
 * code is derived from the reason unless the caller names one (run.job.unplaceable, run.job.ttl).
 * `workerEnded` is true only when the worker the job is placed on proved this end for good (the poller's mirror,
 * botEnded/providerEnded): any other end (a ttl, a failure Run gave up on, a worker's provisional cancel) leaves the
 * job's long args held until that worker answers (migrations/0025_job_args_end.sql). → { row, changed }
 */
async function settle(db, id, { state, exit = null, code = null, result = null, wallMs = null, errorCode = null, errorDetail = null, at, workerEnded = false }) {
    if (!isEndState(state)) fail(422, 'run.invalid_input', `settle: ${state} is not an end state`);
    // run.job-read-result@1 requires `error` on failed and expired and null everywhere else, so an error
    // code is only ever written for those two: a caller asking for one on a cancel or a success is ignored
    // rather than allowed to store a row this service could no longer render.
    const failed = state === 'failed' || state === 'expired';
    const derived = state === 'failed' ? ERROR_OF_EXIT[exit] || 'run.job.worker_failed' : state === 'expired' ? ERROR_OF_EXIT[exit] || 'run.job.unplaceable' : null;
    const row = await db.maybe(
        `UPDATE run_jobs SET state = $2, exit_reason = COALESCE($3, exit_reason), exit_code = $4, result = $5,
                wall_ms = GREATEST(wall_ms, COALESCE($6, 0)), finished_ms = $7, updated_at = $7,
                error_code = CASE WHEN $8::boolean THEN COALESCE($9, $10) ELSE NULL END,
                error_detail = CASE WHEN $8::boolean THEN $11 ELSE NULL END,
                job = CASE WHEN $12::boolean THEN job || '{"worker_ended": true}'::jsonb ELSE job END
         WHERE id = $1 AND state NOT IN ('succeeded', 'failed', 'cancelled', 'expired')
         RETURNING *`,
        [id, state, exit, code, result === null || result === undefined ? null : JSON.stringify(result), wallMs,
            at, failed, errorCode, derived, errorDetail, workerEnded === true]);
    if (row) return { row, changed: true };
    return { row: await get(db, id), changed: false };
}

/**
 * One job as run.job-read-result@1 — exactly the contract's shape: placement null while queued, timings
 * from the row (and the job record's placed_at), usage.seconds the metered wall clock / 1000, result only
 * when succeeded, error only when failed or expired.
 */
function toJob(row) {
    const job = obj(row.job);
    const state = row.state;
    const wallMs = Number(row.wall_ms || 0);
    const requester = contracts.ids.parseSubject(String(row.requester));
    return {
        id: row.id,
        project_id: row.project_id,
        requester,
        state,
        class: row.class,
        artifact: job.artifact ?? null,
        inputs: job.inputs ?? [],
        limits: job.limits,
        ttl_ms: Number(row.ttl_ms),
        egress: job.net ?? 'none',
        requirements: job.requirements ?? requirementsDefault(row.class),
        idempotency_key: row.idempotency_key ?? null,
        placement: row.node_id ? { node: row.node_id, provider: row.provider ?? null, region: row.region ?? null } : null,
        timings: {
            created_at: iso(row.created_at),
            placed_at: job.placed_at != null ? iso(job.placed_at) : null,
            started_at: iso(row.started_ms),
            finished_at: iso(row.finished_ms),
        },
        exit: row.exit_reason ? { reason: row.exit_reason, code: row.exit_code == null ? null : Number(row.exit_code) } : null,
        result: state === 'succeeded' ? (row.result ?? null) : null,
        usage: { seconds: wallMs / 1000, wall_ms: wallMs, cpu_ms: null, mem_peak_bytes: null },
        error: row.error_code ? { code: row.error_code, detail: row.error_detail ?? null } : null,
    };
}

/** The read result, validated against the contract (a store bug is a 500 here, never a bad body on the wire). */
function readResult(row) {
    const job = toJob(row);
    contracts.assertValid('run.job-read-result@1', job);
    return job;
}

module.exports = {
    // The store surface the API and the dispatcher bridge (plan T14 step 6) use.
    put, mint, get, getMany, getOwn, list, adminList, cancel, mirror, settle, toJob, readResult, frameOf,
    // The poller's reads (waiting → placed → active → ended).
    waiting, active, dueTtl,
    // The send fence and the ended jobs whose long args wait for their workers' word.
    markSending, held, heldTurn, releaseArgs,
};
