'use strict';

/**
 * /api/v1 — Run's job API for services (capability-guarded Network tokens for audience openvibe.run).
 * The route → capability map is fixed by the six capability manifests (contracts/manifests/capabilities/
 * run.job.*.json) and must not be invented:
 *
 * | Method & path                     | Capability       | Request → answer                              |
 * |-----------------------------------|------------------|-----------------------------------------------|
 * | POST /jobs                        | run.job.submit   | run.job-create-request@1 → run.job-create-result@1 (201 created, 200 idempotent repeat) |
 * | GET  /jobs/:id                    | run.job.read     | common.no-body@1 → run.job-read-result@1       |
 * | GET  /jobs?state=&limit=&cursor=  | run.job.list     | run.job-list-query@1 → run.job-list-result@1   |
 * | POST /jobs/:id/cancel             | run.job.cancel   | common.no-body@1 → run.job-read-result@1       |
 * | POST /jobs/:id/stdin              | run.job.cancel   | { data ≤ 4096, eof } → { sent } (the job's controls: typing to it) |
 * | POST /jobs/:id/stream/ticket      | run.job.stream   | common.no-body@1 → run.job-stream-ticket-result@1 |
 * | GET  /jobs/:id/stream             | run.job.stream   | a ticket in the query or a Bearer token → text/event-stream of run.job-stream-event@1 |
 * | GET  /admin/jobs                  | run.job.admin    | run.job-list-query@1 (with project_id) → run.job-list-result@1 |
 *
 * The project and the requester always come from the token (claims.project_id, claims.sub), NEVER from the
 * body: a body field is never read for either. The one exception is project delegation (ADR-003 amendment
 * 2026-10-12, server/api/auth.js): a first-party service acting for a person names the project in
 * X-OV-Project once Network confirms the person is an admin or owner of it; the person is the requester and
 * the service is stored as via. Such a caller submits and reads the jobs it submitted for that person (any
 * other job is the same 404); list, cancel and stream are 403 project.not_delegated. run.job.admin additionally reads and cancels any project's
 * job (the manifest says so) and is the only way to pass project_id to a list. Another project's job is
 * always 404 run.job_not_found, never 403: the answer must not say whether the id exists.
 *
 * Errors are RFC 9457 problem+json: 400 run.invalid_request (the body does not match its contract), 401
 * token.required / ticket.*, 403 capability.denied / run.project_required, 404 run.job_not_found, 409
 * run.idempotency.conflict, 413 run.args_too_large, 422 run.limits.exceeded / run.invalid_input.
 *
 * Cancelling is a request, not a state change of its own (plan T14 step 6): a queued job — sent to no node —
 * is cancelled at once, while a placed or running one is marked cancel_requested, Bot is asked for its
 * job_cancel (and asked again by the poller until the job ends), and the job reaches `cancelled` when Bot
 * reports it. Run never says cancelled for work a node may still be doing.
 */
const express = require('express');
const contracts = require('openvibe-contracts');
const { ids } = contracts;
const { fail, iso, isJobId, WAITING } = require('../util');
const store = require('../jobs/store');
const { createDrain } = require('../drain');
const inputRefs = require('../jobs/input-refs');
const startWaits = require('../jobs/start-waits');

// The six capabilities this router enforces, one per route above (contracts/manifests/capabilities).
const CAP = {
    submit: 'run.job.submit',
    read: 'run.job.read',
    list: 'run.job.list',
    cancel: 'run.job.cancel',
    stream: 'run.job.stream',
    admin: 'run.job.admin',
};
const IDEMPOTENCY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const STATES = ['queued', 'placed', 'running', 'succeeded', 'failed', 'cancelled', 'expired'];

/**
 * POST /jobs: validate a run.job-create-request@1 body, or answer 400 with the contract's own errors. starts_at (plan 377)
 * is read by Run before the pinned contract, which does not have it yet (server/jobs/start-waits.js contractPart).
 */
function validCreate(body, { startWaits: enabled = false } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'run.invalid_request', 'the body must be a JSON object (run.job-create-request@1)');
    if (body.waits_for !== undefined && body.starts_at !== undefined) fail(400, 'run.invalid_request', 'Name one wait only');
    const { rest, errors: startErrors } = startWaits.contractPart(body, { enabled });
    const v = contracts.validate('run.job-create-request@1', rest);
    const errors = [...startErrors, ...(v.valid ? [] : v.errors)];
    if (errors.length) {
        const err = new Error('the body does not match run.job-create-request@1');
        err.status = 400;
        err.code = 'run.invalid_request';
        err.detail = errors.map((e) => `${e.path} ${e.message}`).join('; ').slice(0, 1000);
        err.extra = { errors: errors.slice(0, 20) };
        throw err;
    }
    return body;
}

/** The project's own caps (server/config.js): a request over one is refused 422, never silently lowered. */
function checkLimits(body, caps) {
    if (body.limits.wall_ms > caps.maxWallMs) fail(422, 'run.limits.exceeded', `limits.wall_ms is at most ${caps.maxWallMs} ms for a project`);
    if (body.limits.cpu_ms > caps.maxCpuMs) fail(422, 'run.limits.exceeded', `limits.cpu_ms is at most ${caps.maxCpuMs} ms for a project`);
    if (body.limits.mem_bytes > caps.maxMemBytes) fail(422, 'run.limits.exceeded', `limits.mem_bytes is at most ${caps.maxMemBytes} bytes for a project`);
    // The lifetime is checked whether the caller named it or took the contract's default
    // (limits.wall_ms + 600000): a default that lands over the cap is refused, never quietly shortened.
    const ttl = body.ttl_ms != null ? body.ttl_ms : body.limits.wall_ms + 600_000;
    if (ttl > caps.maxTtlMs) fail(422, 'run.limits.exceeded', `ttl_ms is at most ${caps.maxTtlMs} ms for a project (${body.ttl_ms != null ? 'asked for' : 'the default, limits.wall_ms + 600000, is'} ${ttl} ms)`);
    if (body.args !== undefined && Buffer.byteLength(JSON.stringify(body.args)) > caps.maxArgsBytes) fail(413, 'run.args_too_large', `args serialize to at most ${caps.maxArgsBytes} bytes`);
    const names = (body.inputs || []).map((i) => i.name);
    if (new Set(names).size !== names.length) fail(422, 'run.invalid_input', 'input names must be unique');
    // egress public/openvibe-only is not refused here: which node may run it is placement's decision and
    // the job waits queued until a node offers it (the dispatcher bridge, plan T14 step 6).
}

/** The idempotency key of a submit: body.idempotency_key or the Idempotency-Key header, never disagreeing. */
function idempotencyKey(req, body) {
    const header = req.get('Idempotency-Key');
    const inBody = body.idempotency_key;
    if (header != null && inBody != null && header !== inBody) fail(422, 'run.invalid_input', 'the Idempotency-Key header and body.idempotency_key disagree');
    const key = header != null ? header : inBody;
    if (key == null) return `auto:${ids.ulid().toLowerCase()}`;
    if (!IDEMPOTENCY_RE.test(key)) fail(422, 'run.invalid_input', 'idempotency_key must match ^[A-Za-z0-9._:-]{1,128}$');
    return key;
}

/** GET /jobs and GET /admin/jobs: a run.job-list-query@1 query string, or 400. */
function listQuery(query) {
    const q = {
        ...(query.state !== undefined ? { state: query.state } : {}),
        ...(query.project_id !== undefined ? { project_id: query.project_id } : {}),
        ...(query.limit !== undefined ? { limit: query.limit } : {}),
        ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
    };
    const v = contracts.validate('run.job-list-query@1', q);
    if (!v.valid) fail(400, 'run.invalid_request', `the query does not match run.job-list-query@1: ${v.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`);
    return { state: q.state ?? null, project_id: q.project_id ?? null, limit: q.limit === undefined ? 50 : Number(q.limit), cursor: q.cursor ?? null };
}

/** The archived run.job-stream-ticket-result@1 answer (validated against its contract before it is sent). */
function ticketResult({ ticket, expiresAtMs, expiresIn, streamUrl, jobId }) {
    const body = { ticket, expires_at: iso(expiresAtMs), expires_in: expiresIn, stream_url: streamUrl, job_id: jobId };
    contracts.assertValid('run.job-stream-ticket-result@1', body);
    return body;
}

/**
 * v1Router({ config, db, valkey, apiAuth, stream, tickets, events, dispatch, now, log }).
 * Every route is mounted with apiAuth.requireCapability('run.job.…') — exactly the capability of its
 * manifest — and the middleware of the app ran first, so req.principal is always resolved.
 */
function v1Router({ config, db, apiAuth, stream, tickets, events, dispatch, inputs = null, now = () => Date.now(), log = console, drain = createDrain() }) {
    const r = express.Router();
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
    /** The route's capability, from the token's grant list (openvibe-contracts capabilities.check). */
    const guard = apiAuth.requireCapability;
    const admin = (req) => apiAuth.granted(req.principal, 'run.job.admin');

    /**
     * One job, scoped to the token's project — or to any project with run.job.admin. Null when the id is
     * not a job id, does not exist, or belongs to another project: all three are the same 404 to the caller.
     */
    async function getJob(req, id, { delegated = false } = {}) {
        if (!isJobId(id)) return null;
        if (admin(req) && !req.principal.delegated) return store.get(db, id, null);
        const scope = apiAuth.requireProject(req, { delegated });
        if (scope.via) return store.getOwn(db, id, { projectId: scope.project, requester: scope.requester, via: scope.via });
        return store.get(db, id, scope.project);
    }

    r.use((req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });

    // ── POST /jobs — run.job.submit ────────────────────────────────────────────
    r.post('/jobs', guard('run.job.submit'), wrap(async (req, res) => {
        const { project: projectId, requester, via } = apiAuth.requireProject(req, { delegated: true });
        const body = validCreate(req.body, { startWaits: config.dispatch.startWaits });
        if (body.waits_for) {
            if (!config.events.waitTopics.length || config.events.secret.length < 32) {
                fail(422, 'run.job.waits_for_off', 'Run is not taking event waits here');
            }
            if (!config.events.waitTopics.includes(body.waits_for.topic)) {
                fail(422, 'run.job.wait_topic_not_approved', 'This topic is not approved for waiting');
            }
        }
        checkLimits(body, config.limits);
        // The earliest start (plan 377): held in a time wait until then, refused while the sweep that ends it is off.
        const startsMs = startWaits.startOf(body, now(), { enabled: config.dispatch.startWaits });
        // A pinned machine (Codes C9c): the job is refused now when it is not connected, never placed on another one.
        if (body.node) {
            let pin;
            try { pin = await dispatch.pinStatus(body.node, body.class, requester, { fresh: true, net: body.egress || 'none' }); } catch (e) {
                fail(503, 'run.dispatch.no_offers', `Run could not read which machines are connected (${e.code || e.message})`);
            }
            if (!pin.ok) fail(pin.code === 'run.job.node_offline' ? 409 : 422, pin.code, pin.detail);
        }
        const key = idempotencyKey(req, body);
        const refs = inputRefs.recordOf(body.args, { projectId, requester, via });
        const at = now();
        if (body.waits_for && refs) fail(422, 'run.job.starts_after_inputs', 'Inputs in the input store cannot wait for an event');
        startWaits.checkInputs(startsMs, refs, at);
        // While Run drains for an update (server/drain.js) a new job is refused and its row rolled back; a repeat of a job
        // already admitted (the same key and body) still answers that job, and the same key with other work is still 409.
        const out = await drain.admit(() => db.tx(async (t) => {
            // Big inputs in the input store (server/jobs/input-refs.js): bytes already gone are refused before a row
            // exists, so the key stays free for the same request with fresh bytes. A repeat of a job already stored is
            // answered by that job, whatever became of its bytes since. Checked and inserted under the refs' lock, so
            // an ended job's sweep (server/jobs/inputs-end.js) cannot remove them between the check and the row.
            if (refs && inputs) {
                await inputRefs.lock(t, refs);
                if (!(await store.byKey(t, projectId, key))) {
                    let gone;
                    try { gone = await inputRefs.firstGone(inputs, refs); } catch (e) {
                        fail(503, 'run.input.check_unavailable', `Run could not reach the input store (${e.code || 'no answer'}); try again`);
                    }
                    if (gone) fail(422, 'run.input_gone', inputRefs.goneDetail(gone));
                }
            }
            const made = await store.mint(t, body, { projectId, requester, via, idempotencyKey: key, now: at, inputRefs: refs, startsMs });
            // The queued event is written in the same transaction as the row (never for an idempotent repeat:
            // the row key run:<job id>:queued is already taken, and that replay is the row that exists).
            if (made.created) await events.queued(t, made.row, { traceparent: req.ov && req.ov.traceparent });
            if (made.created) drain.refuseNew();
            return made;
        }));
        // The job stays queued here; the dispatcher's poller places and sends it (server/dispatch/index.js
        // → server/jobs/poller.js), so a submit never waits on Network or Bot.
        if (out.created) stream.seed(out.row);
        res.status(out.created ? 201 : 200).json({ created: out.created, job: store.readResult(out.row) });
    }));

    // ── GET /jobs — run.job.list ───────────────────────────────────────────────
    r.get('/jobs', guard('run.job.list'), wrap(async (req, res) => {
        const q = listQuery(req.query);
        // "project_id: Admin only (run.job.admin): list this project's jobs; with run.job.list it is refused 403."
        if (q.project_id && !admin(req)) fail(403, 'capability.denied', 'run.job.admin is required to list another project\'s jobs');
        const projectId = q.project_id || apiAuth.requireProject(req).project;
        const { rows, nextCursor } = await store.list(db, projectId, q);
        res.json({ jobs: rows.map(store.readResult), next_cursor: nextCursor });
    }));

    // ── GET /jobs/:id — run.job.read ───────────────────────────────────────────
    r.get('/jobs/:id', guard('run.job.read'), wrap(async (req, res) => {
        const row = await getJob(req, req.params.id, { delegated: true });
        if (!row) fail(404, 'run.job_not_found', 'no such job');
        // Placement A1: the default answer is exactly run.job-read-result@1 (its contract forbids extra fields), so the
        // one line saying why rides beside it when the caller asks with ?explain=1. A queued job that waits for a reason
        // Run can name (util WAITING) answers it as `waiting` { code, detail }, and that line is its explain line; a
        // queued job with no such reason answers `waiting: null`. Any other state has no `waiting` at all, so the body
        // beside `explain` stays exactly the contract's.
        const job = store.readResult(row);
        if (req.query.explain !== '1') return res.json(job);
        const queued = row.state === 'queued';
        const code = queued && row.job && row.job.waiting;
        const waiting = code && Object.hasOwn(WAITING, String(code)) ? { code, detail: WAITING[code] } : null;
        res.json({ ...job, explain: row.placement_explain ? { line: row.placement_line || row.placement_explain.line, ranked: row.placement_explain.ranked || [], rejected: row.placement_explain.rejected || [], others_hidden: Number(row.placement_explain.others_hidden) || 0 }
            : waiting ? { line: waiting.detail, ranked: [], rejected: [], others_hidden: 0 } : null, ...(queued ? { waiting } : {}) });
    }));

    // ── POST /jobs/:id/cancel — run.job.cancel ─────────────────────────────────
    r.post('/jobs/:id/cancel', guard('run.job.cancel'), wrap(async (req, res) => {
        // A delegating service cancels only the jobs it started for that person (getOwn: via and requester match).
        const row = await getJob(req, req.params.id, { delegated: true });
        if (!row) fail(404, 'run.job_not_found', 'no such job');
        const at = now();
        const out = await db.tx(async (t) => {
            const moved = await store.cancel(t, row.id, row.project_id, at);
            if (moved.cancelled) await events.cancelled(t, moved.row, { traceparent: req.ov && req.ov.traceparent });   // run:<id>:cancelled — a replay is the same row
            return moved;
        });
        // A placed or running job is only marked cancel_requested: Bot may already have it on a node, so the
        // dispatcher sends job_cancel (here, and again on the next tick if this call did not land) and the
        // job reaches `cancelled` when Bot reports it (step 6).
        if (out.cancelRequested) await dispatch.cancel(out.row);
        if (out.cancelled) stream.state(out.row.id, out.row.state, at);
        res.json(store.readResult(out.row));
    }));

    // ── POST /jobs/:id/stdin — run.job.cancel (the job's controls) ─────────────
    // What the person typed to their running interactive job (2026-11-16): an agent's own sign-in reads the code its
    // sign-in page shows. Only the job's own person (or the service acting for them: getJob's delegated rule) types to it.
    r.post('/jobs/:id/stdin', guard('run.job.cancel'), wrap(async (req, res) => {
        const row = await getJob(req, req.params.id, { delegated: true });
        if (!row) fail(404, 'run.job_not_found', 'no such job');
        const b = req.body || {};
        const data = typeof b.data === 'string' ? b.data : '';
        if (Buffer.byteLength(data) > 4096) fail(422, 'run.invalid_input', 'data is text of at most 4096 bytes');
        if (row.state !== 'running') fail(409, 'run.job_not_running', 'the job is not running');
        const out = await dispatch.stdin(row, { data, eof: b.eof === true });
        if (out.reason === 'run.job_not_interactive') fail(409, out.reason, 'this job does not take input');
        res.json({ job_id: row.id, sent: out.sent });
    }));

    // ── POST /jobs/:id/stream/ticket — run.job.stream ──────────────────────────
    r.post('/jobs/:id/stream/ticket', guard('run.job.stream'), wrap(async (req, res) => {
        // A delegating service gets a ticket only for a job it started for that person; the ticket opens that one stream.
        const row = await getJob(req, req.params.id, { delegated: true });
        if (!row) fail(404, 'run.job_not_found', 'no such job');
        if (!tickets.get()) fail(503, 'run.stream.disabled', 'stream tickets are disabled: no stream key is configured (RUN_STREAM_PRIVATE_KEY or RUN_STREAM_KEY_FILE)');
        const { ticket, claims } = tickets.mint({ jobId: row.id, projectId: row.project_id });
        stream.seed(row);   // the stream that follows replays this job's state even if this process never saw it
        res.json(ticketResult({
            ticket, expiresAtMs: claims.exp * 1000, expiresIn: claims.exp - claims.iat,
            streamUrl: `${config.baseUrl}/api/v1/jobs/${row.id}/stream`, jobId: row.id,
        }));
    }));

    // ── GET /jobs/:id/stream — run.job.stream: a ticket, or a Bearer service token ─────
    // A browser cannot send a header on an EventSource, so the POST above mints a two-minute ticket and this
    // route accepts it in the query. A service that can send a header uses its own Network service token
    // holding run.job.stream instead (the manifest: "GET /api/v1/jobs/:id/stream?ticket= (or with a Bearer
    // token)"); a token is never accepted in the query string, where it would land in logs.
    r.get('/jobs/:id/stream', wrap(async (req, res) => {
        const token = Array.isArray(req.query.ticket) ? null : req.query.ticket;
        const bearer = String(req.headers.authorization || '').startsWith('Bearer ');
        let row = null;
        if (token) {
            const verified = tickets.verify(token);   // single use: the jti is consumed here, so one ticket opens one stream
            if (!verified.ok) fail(401, verified.code, verified.reason);
            if (verified.claims.sub !== req.params.id) fail(403, 'run.stream.ticket_mismatch', 'this ticket is for another job');
            row = await store.get(db, req.params.id, verified.claims.project);
        } else if (bearer) {
            // The same capability the other routes' guards enforce, checked here because this route's other
            // door is a query string a middleware cannot see.
            const p = req.principal;
            if (p.kind !== 'service') fail(403, 'capability.denied', 'run.job.stream is granted to service principals only');
            if (p.delegated) fail(403, 'project.not_delegated', 'a delegated call does not stream; a token that names the project does');
            const decision = contracts.capabilities.check(p.claims, 'run.job.stream');
            if (!decision.allowed) fail(403, decision.code || 'capability.denied', decision.reason);
            const project = apiAuth.projectOf(p);
            if (!project) fail(403, 'run.project_required', 'this token names no project: a stream is scoped to the project the token names');
            if (!isJobId(req.params.id)) fail(404, 'run.job_not_found', 'no such job');
            row = await store.get(db, req.params.id, project);   // another project's job: 404, never 403
        } else {
            fail(401, 'ticket.required', 'open the stream with ?ticket= from POST /api/v1/jobs/:id/stream/ticket, or with a Bearer token holding run.job.stream');
        }
        if (!row) fail(404, 'run.job_not_found', 'no such job');
        if (!stream.canAttach(row.id)) fail(503, 'run.stream.busy', 'too many streams on this job; try again shortly');

        const lastEventId = Number.parseInt(String(req.get('Last-Event-ID') || req.query.last_event_id || '0'), 10) || 0;
        stream.seed(row);   // a restart or another process: replay the state the row is in

        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');   // nginx: never buffer an event stream
        res.flushHeaders?.();

        let sub = null;
        const finish = () => {
            clearInterval(beat);
            if (sub) sub.unsubscribe();
            if (!res.writableEnded) res.end();
        };
        const write = (event) => {
            res.write(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
            // The contract: end is the job's last event and the server closes the stream after it.
            if (event.type === 'end') finish();
        };
        // A comment every heartbeat keeps proxies and the client from timing the stream out; the replay
        // happens inside subscribe, before the first beat.
        const beat = setInterval(() => { res.write(': keep-alive\n\n'); }, config.stream.heartbeatMs);
        beat.unref?.();
        sub = stream.subscribe(row.id, { lastEventId, onEvent: write });
        req.on('close', finish);
        res.on('close', finish);
        if (sub.ended) finish();   // an ended job: the replay is the whole answer
    }));

    // ── GET /admin/jobs — run.job.admin ────────────────────────────────────────
    r.get('/admin/jobs', guard('run.job.admin'), wrap(async (req, res) => {
        const q = listQuery(req.query);
        const { rows, nextCursor } = await store.adminList(db, q);
        res.json({ jobs: rows.map(store.readResult), next_cursor: nextCursor });
    }));

    return r;
}

module.exports = { v1Router, CAP, IDEMPOTENCY_RE, validCreate, checkLimits, idempotencyKey, listQuery, ticketResult };
