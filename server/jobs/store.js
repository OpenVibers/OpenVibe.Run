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
 * which the dispatcher bridge turns into a job_cancel in plan T14 step 6). server/dispatch/index.js
 * assembles the frame from the platform.job@1 keys alone and validates it before anything is sent.
 *
 * The store is row access only: every state change happens inside the caller's transaction, so the
 * run.job.* event (server/jobs/events.js) exists if and only if the change committed.
 */
const contracts = require('openvibe-contracts');
const { identity, ERASED } = require('./args-end');
const startWaits = require('./start-waits');
const erasedSubjects = require('./erased-subjects');
const { fail, iso, readCursor, cursorOf, requirementsDefault, WAITING, newJobId } = require('../util');

// Run's own error code per platform.job-frame@1 job_exit reason (run.job-read-result@1 $defs.error).
const ERROR_OF_EXIT = {
    limit: 'run.job.limit',
    stopped: 'run.job.stopped',
    failed: 'run.job.worker_failed',
    ttl: 'run.job.ttl',
    exited: 'run.job.exit_nonzero',
    cancelled: null,
};
const UNPLACEABLE_DETAIL = 'No computer was free for this job in the time it had. Try again in a while.';
const END_STATES = ['succeeded', 'failed', 'cancelled', 'expired'];
const isEndState = (state) => END_STATES.includes(state);
// The requester of a job whose person's account was erased (server/account-data.js): the project's record of the work
// stays, nothing of it is sent to a node again. It names no one, so it is no subject-ref@1 either: the job's read and
// its run.job.* events show it as the principal system:deleted (toJob), never a person, so a job that was placed or
// running at the erasure still mirrors its start, ends with its meter and event, and leaves the project's list readable.
const DELETED = 'user:deleted';
const deletedRef = () => ({ type: 'system', id: 'deleted' });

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
    return {
        class: row.class,
        artifact: job.artifact ?? null,
        args: identity(job.args, row.args_ended),   // an ended job may keep only a long text's hash
        inputs: job.inputs ?? [],
        limits: job.limits,
        ttl_ms: Number(row.ttl_ms),
        egress: job.net ?? 'none',
        requirements: job.requirements ?? requirementsDefault(row.class),
        // A pinned machine (Codes C9c): part of what an idempotent repeat is compared on, so a repeat that adds or
        // drops the pin with the same key is a different request, never silently the first job.
        node: job.node ?? null,
        // The earliest start (plan 377): a repeat that moves it, adds it or drops it is a different request.
        starts_at: job.starts_at ?? null,
        waits_for: job.waits_for ?? null,
    };
}

/**
 * Normalize a validated run.job-create-request@1 body into the row to store: defaults filled (args {},
 * inputs [], egress none, requirements the contract's default, ttl_ms limits.wall_ms + 600000), the id
 * minted by Run (job_<ULID>; Run owns run.job.* and passes it to Bot unchanged).
 */
function normalize(body, { projectId, requester, via = null, idempotencyKey, now, inputRefs: refs = null, startsMs = null }) {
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
        // The earliest start the caller named (server/jobs/start-waits.js), as Run read it; never in the frame.
        ...(startsMs != null ? { starts_at: iso(startsMs) } : {}),
        ...(body.waits_for ? { waits_for: body.waits_for } : {}),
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
        // The refs of the job's big inputs and whose they are (server/jobs/input-refs.js): what the end removes. Only
        // the caller that checked them under their lock passes them (POST /api/v1/jobs); a job Run makes itself has none.
        input_refs: refs || null,
        starts_ms: startsMs,
    };
}

/**
 * Insert a new job. The same (project_id, idempotency_key) already there returns that row, created:false. A job for a
 * person whose account was erased in the last two hours is refused (403 project.not_delegated): a delegation Run had cached
 * before the erasure says nothing about a person who is gone (server/jobs/erased-subjects.js). Called in the
 * submit's transaction, so the mark's lock is held until the row commits.
 */
async function put(db, row) {
    if (await erasedSubjects.erased(db, row.requester)) fail(403, 'project.not_delegated', 'the person this job is for has deleted their account');
    const inserted = await db.maybe(
        `INSERT INTO run_jobs (id, project_id, requester, via, idempotency_key, class, job, ttl_ms, state, created_at, updated_at, wall_ms, usage_read, input_refs, starts_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (project_id, idempotency_key) DO NOTHING
         RETURNING *`,
        [row.id, row.project_id, row.requester, row.via, row.idempotency_key, row.class, JSON.stringify(row.job), row.ttl_ms, row.state, row.created_at, row.updated_at, row.wall_ms, row.usage_read,
            row.input_refs ? JSON.stringify(row.input_refs) : null, row.starts_ms ?? null]);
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
 *
 * `inputRefs` is server/jobs/input-refs.js recordOf() of the args, passed only by a caller that holds lock() on them
 * and asked the input store in this transaction (POST /api/v1/jobs). Without it the row records none, so the sweep
 * never removes bytes for it and the send never checks them: a check's matrix or a race's side is plain JSON.
 */
async function mint(db, body, { projectId, requester, via = null, idempotencyKey, now, inputRefs: refs = null, startsMs = null }) {
    const row = normalize(body, { projectId, requester, via, idempotencyKey, now, inputRefs: refs, startsMs });
    const out = await put(db, row);
    // A job whose start is still ahead is held in a wait in this same transaction: no wait, no job.
    if (out.created) return { row: await startWaits.hold(db, out.row, now), created: true };
    if ((via || out.row.via) && (out.row.requester !== requester || (out.row.via || null) !== via)) {
        fail(409, 'run.idempotency.conflict', `idempotency_key ${idempotencyKey} was already used in this project`);
    }
    // The first job's arguments left with its requester's account (server/jobs/args-end.js): nothing says this is the
    // same request, so it is not answered as one.
    if (out.row.args_ended === ERASED) fail(409, 'run.idempotency.conflict', `idempotency_key ${idempotencyKey} was already used in this project`);
    if (canonical(recordOf(out.row)) !== canonical(recordOf(row))) {
        fail(409, 'run.idempotency.conflict', `idempotency_key ${idempotencyKey} was first used by ${out.row.id} with a different body`);
    }
    return out;
}

/** The job a project already holds under an idempotency key, or null. */
const byKey = (db, projectId, key) => db.maybe('SELECT * FROM run_jobs WHERE project_id = $1 AND idempotency_key = $2', [projectId, key]);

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

/** Jobs still waiting for a node, oldest first: what the poller places and sends. A job held for its start is not one yet. */
const waiting = (db, limit, after = null) => dispatchPage(db, "state = 'queued' AND held_by_wait IS NULL", limit, after);

/** Jobs a node may hold — placed or running — oldest first: what the poller mirrors from Bot. */
const active = (db, limit, after = null) => dispatchPage(db, "state IN ('placed', 'running')", limit, after);

/** Advance past the previous batch, including rows created in the same millisecond. */
function dispatchPage(db, where, limit, after) {
    return db.many(`SELECT * FROM run_jobs WHERE ${where}${after ? ' AND (created_at, id) > ($2::bigint, $3::text)' : ''}
        ORDER BY created_at, id LIMIT $1`, after ? [limit, after.created_at, after.id] : [limit]);
}

/** Prune process-local bookkeeping without loading every open job's args or treating an unpolled page as ended. */
const trackedOpen = (db, ids) => ids.length ? db.many(
    `SELECT id, job->'cancel_requested' AS cancel_requested FROM run_jobs
     WHERE id = ANY($1::text[]) AND state IN ('queued', 'placed', 'running')`, [ids]) : Promise.resolve([]);

/**
 * Jobs whose lifetime ran out and that have not ended, oldest first: the sweeper. The lifetime counts from the job's
 * start when it named a later one (starts_ms), else from its creation (GREATEST skips a NULL starts_ms).
 */
const dueTtl = (db, at, limit = 500) => db.many(`SELECT * FROM run_jobs WHERE state IN ('queued', 'placed', 'running') AND GREATEST(created_at, starts_ms) + ttl_ms <= $1 ORDER BY created_at, id LIMIT $2`, [at, limit]);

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
    if (moved) {
        // A job held for its start: its wait ends with it (after the job left queued, so nothing is released).
        await startWaits.endHold(db, moved, at);
        return { row: moved, cancelled: true, cancelRequested: false };
    }
    const asked = await db.maybe(
        `UPDATE run_jobs SET job = jsonb_set(job, '{cancel_requested}', 'true'::jsonb), updated_at = $3
         WHERE id = $1 AND project_id = $2 AND state IN ('placed', 'running')
           AND job->>'cancel_requested' IS DISTINCT FROM 'true' RETURNING *`,
        [id, projectId, at]);
    if (asked) return { row: asked, cancelled: false, cancelRequested: true };
    return { row: await get(db, id, projectId), cancelled: false, cancelRequested: false };
}

/**
 * Inside the account erasure's transaction (server/account-data.js): the queued jobs of these requesters end
 * `cancelled`, as cancel() ends one, and a start wait holding one ends with it. A queued job was never sent anywhere,
 * so nothing is left to send after the person is gone; a poller that read the row before this moved it finds it no
 * longer queued when it records the send, and asks the worker to stop it (server/jobs/poller.js placeOne()). The
 * caller writes each one's run.job.cancelled in the same transaction and tells the stream once it committed, as the
 * cancel route does.
 * → the rows ended
 */
async function cancelQueuedOf(t, requesters, at) {
    const rows = await t.many(
        `UPDATE run_jobs SET state = 'cancelled', updated_at = $2, finished_ms = $2
         WHERE requester = ANY($1::text[]) AND state = 'queued' RETURNING *`,
        [requesters, at]);
    for (const row of rows) await startWaits.endHold(t, row, at);
    return rows;
}

/**
 * Put a placed job back in the queue after its worker refused it before it started (not_ready, shutting_down):
 * placement, timings, meter and placed_at are cleared, so the row reads as queued again. Only a row that never
 * started, read no usage and has no cancel pending moves, and never one whose person's account was erased (requester
 * DELETED): the erasure ended their queued jobs and left a placed one only because a node may be running it, so a node
 * refusing it ends it (server/jobs/poller.js) rather than queueing it, its arguments still in the row, for another
 * node. → the row, or null.
 */
async function requeue(db, id, at) {
    return db.maybe(
        `UPDATE run_jobs SET state = 'queued', node_id = NULL, provider = NULL, region = NULL,
                started_ms = NULL, finished_ms = NULL, exit_reason = NULL, exit_code = NULL, result = NULL,
                wall_ms = 0, usage_read = 0, error_code = NULL, error_detail = NULL,
                placement_line = NULL, placement_option_key = NULL, placement_step_kind = NULL, placement_explain = NULL,
                job = job - 'placed_at' - 'seat', updated_at = $2
         WHERE id = $1 AND state IN ('placed', 'running') AND started_ms IS NULL AND usage_read = 0
           AND COALESCE(job->>'cancel_requested', 'false') <> 'true' AND requester <> $3 RETURNING *`,
        [id, at, DELETED]);
}

// The state a mirror leaves the row in, written once and used by every column, so each column is judged by the
// same old row the state is (a column may only take a value run.job-read-result@1 allows in the state it lands in).
// Bot's answer moves the row only into a state the row can back: an end state never changes (the answer of a job the
// API cancelled or the ttl swept while the poll was in flight cannot revive it), only placed and running are moved
// into here (an end state is settle()'s, so its event and settlement are never skipped), placed/running need a
// placement and running a start; an answer missing them leaves the state as it is.
const MIRROR_NEXT = `(CASE
                 WHEN state IN ('succeeded', 'failed', 'cancelled', 'expired') THEN state
                 WHEN $2::text IS NULL THEN state
                 WHEN $2::text NOT IN ('placed', 'running') THEN state
                 WHEN COALESCE($3, node_id) IS NULL THEN state
                 WHEN $2::text = 'running' AND COALESCE($6, started_ms) IS NULL THEN state
                 ELSE $2::text END)`;
// A row the mirror leaves queued stays bare: run.job-read-result@1 pins placement, exit, placed_at, started_at and
// finished_at to null while queued, so no placement, start or meter is written onto it.
const MIRROR_BARE = `${MIRROR_NEXT} = 'queued'`;

/**
 * Copy what Bot answers for a job (plan T14 step 6, R1c): state, placement, start and the metered wall clock.
 * Run keeps its own job record otherwise untouched; the first placement stamps placed_at, which
 * run.job-read-result@1 requires from `placed` on. → the row, or null.
 */
async function mirror(db, id, bot = {}, at) {
    // placed_at only belongs to a real placement state; a queued Bot row must never carry one (run.job-read-result@1).
    const placed = bot.node_id && ['placed', 'running'].includes(bot.state) ? at : null;
    // The end fields (finished_at, exit, result) are never mirrored: they are settle()'s, written with the end state
    // and its event. placed and running require exit and finished_at null, and queued requires them null too.
    return db.maybe(
        `UPDATE run_jobs SET
             state = ${MIRROR_NEXT},
             node_id = CASE WHEN ${MIRROR_BARE} THEN node_id ELSE COALESCE($3, node_id) END,
             provider = CASE WHEN ${MIRROR_BARE} THEN provider ELSE COALESCE($4, provider) END,
             region = CASE WHEN ${MIRROR_BARE} THEN region ELSE COALESCE($5, region) END,
             started_ms = CASE WHEN ${MIRROR_BARE} THEN started_ms ELSE COALESCE($6, started_ms) END,
             wall_ms = CASE WHEN ${MIRROR_BARE} THEN wall_ms ELSE GREATEST(wall_ms, COALESCE($7, 0)) END,
             usage_read = CASE WHEN ${MIRROR_BARE} THEN usage_read ELSE GREATEST(usage_read, COALESCE($8, 0)) END,
             job = CASE WHEN $9::bigint IS NULL OR job ? 'placed_at' OR ${MIRROR_NEXT} NOT IN ('placed', 'running') THEN job
                        ELSE jsonb_set(job, '{placed_at}', to_jsonb($9::bigint)) END,
             placement_line = CASE WHEN ${MIRROR_BARE} THEN placement_line ELSE COALESCE($11, placement_line) END,
             placement_option_key = CASE WHEN ${MIRROR_BARE} THEN placement_option_key ELSE COALESCE($12, placement_option_key) END,
             placement_step_kind = CASE WHEN ${MIRROR_BARE} THEN placement_step_kind ELSE COALESCE($13, placement_step_kind) END,
             placement_explain = CASE WHEN ${MIRROR_BARE} THEN placement_explain ELSE COALESCE($14::jsonb, placement_explain) END,
             updated_at = $10
         WHERE id = $1 RETURNING *`,
        [id, bot.state ?? null, bot.node_id ?? null, bot.provider ?? null, bot.region ?? null, bot.started_ms ?? null,
            bot.wall_ms ?? null, bot.usage_read ?? null, placed, at,
            bot.placement_line ?? null, bot.placement_option_key ?? null, bot.placement_step_kind ?? null,
            bot.placement_explain === undefined || bot.placement_explain === null ? null : JSON.stringify(bot.placement_explain)]);
}

/**
 * Reach an end state (the API's cancel uses cancel(), the ttl sweeper and the dispatcher bridge use this).
 * The first settlement wins; a second is a no-op (changed:false), so the run.job.* event of a state is
 * enqueued once. `exit` is the platform.job-frame@1 job_exit reason, `code` its exit status; the error
 * code is derived from the reason unless the caller names one (run.job.unplaceable, run.job.ttl).
 * → { row, changed }
 */
async function settle(db, id, { state, exit = null, code = null, result = null, wallMs = null, errorCode = null, errorDetail = null, at }) {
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
                error_detail = CASE WHEN $8::boolean THEN
                    CASE WHEN $2 = 'expired' AND COALESCE($9, $10) = 'run.job.unplaceable' AND node_id IS NULL
                         THEN $12 ELSE $11 END
                    ELSE NULL END
         WHERE id = $1 AND state NOT IN ('succeeded', 'failed', 'cancelled', 'expired')
         RETURNING *`,
        [id, state, exit, code, result === null || result === undefined ? null : JSON.stringify(result), wallMs,
            at, failed, errorCode, derived, errorDetail, UNPLACEABLE_DETAIL]);
    if (row) return { row, changed: true };
    return { row: await get(db, id), changed: false };
}

/**
 * Why a queued job waits (a util WAITING key), kept on its record until the next placement pass says otherwise; null
 * clears it. An ended job keeps the last one: it is what its unplaceable end says.
 */
function noteWaiting(db, id, code) {
    return db.maybe(`UPDATE run_jobs SET job = CASE WHEN $2::text IS NULL THEN job - 'waiting' ELSE job || jsonb_build_object('waiting', $2::text) END
        WHERE id = $1 AND state = 'queued' AND (job->>'waiting') IS DISTINCT FROM $2::text RETURNING id`, [id, code]);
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
    const requester = row.requester === DELETED ? deletedRef() : contracts.ids.parseSubject(String(row.requester));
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
        // Older expired rows used an internal placement diagnostic. Show the same plain
        // receipt as new rows, without changing their machine-readable code.
        error: row.error_code ? { code: row.error_code, detail: state === 'expired' && row.error_code === 'run.job.unplaceable' && !row.node_id
            ? (Object.hasOwn(WAITING, String(job.waiting)) ? WAITING[job.waiting] : UNPLACEABLE_DETAIL) : row.error_detail ?? null } : null,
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
    put, mint, byKey, get, getMany, getOwn, list, adminList, cancel, cancelQueuedOf, requeue, mirror, settle, noteWaiting, toJob, readResult, frameOf,
    // The poller's reads (waiting → placed → active → ended).
    waiting, active, trackedOpen, dueTtl,
    DELETED,
};
