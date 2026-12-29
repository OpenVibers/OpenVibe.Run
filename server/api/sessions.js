'use strict';

/**
 * Run sessions' API (contracts 0.223.0, the Desks plan's D6), under /api/v1 behind api/auth.js:
 *
 *   POST /api/v1/sessions                    run.session.create   run.session-create-request@1 → 201 run.session@1 (200 for
 *                                                                 an idempotent repeat); ?approved_hour_nano= the most an
 *                                                                 hour a desktop on OpenVibe's machines may cost (the
 *                                                                 person's own token only, server/sessions/billing.js)
 *   GET  /api/v1/sessions                    run.session.read     ?state=running|ended|all&task_id=&limit=&cursor= → run.session-list-result@1
 *   GET  /api/v1/sessions/:id                run.session.read     → run.session@1
 *   POST /api/v1/sessions/:id/commands       run.session.control  run.session-control-request@1 → run.session-control-result@1
 *   POST /api/v1/sessions/:id/end            run.session.control  → run.session@1, ended
 *   GET  /api/v1/sessions/:id/still          run.session.read     the newest frame (JPEG, at most 640 px, at most 1/s);
 *                                                                 the curtain picture while "Curtain now" is up; when the
 *                                                                 desk says what its picture is (plan item 170), also
 *                                                                 X-OV-Frame-Seq, X-OV-Frame-Changed, X-OV-Frame-Blank
 *   POST /api/v1/sessions/:id/curtain        run.session.control  { up } → run.session@1
 *   POST /api/v1/sessions/:id/control/grant  run.session.control  { holder } → { lease }; with RUN_SESSION_GRANT_OWNER_ONLY=1
 *                                                                 the person's own sign-in only (a svc: caller is 403)
 *   POST /api/v1/sessions/:id/control/request run.session.control → { lease }; takes an unheld desk, except that with
 *                                                                 RUN_SESSION_GRANT_OWNER_ONLY=1 an AI's request is only recorded
 *   GET  /api/v1/sessions/:id/snapshot       run.session.read     → { available, snapshot, snapshots } (E2)
 *   POST /api/v1/sessions/:id/snapshot       run.session.control  → 201 { snapshot }
 *   POST /api/v1/sessions/:id/snapshot/restore run.session.create   { snapshot_id? } → 201 run.session@1 + snapshot;
 *                                                                 ?approved_hour_nano= as on POST /sessions (person only)
 *   GET  /api/v1/me/desk-hosts?kind=browser|desktop  run.session.create  the machines that would take a new session of
 *                                                                 that kind from this person now, each with its hour price
 *                                                                 and whether a priced start can be paid; the person, or a
 *                                                                 service acting for them (one naming nobody is 403)
 *   POST /api/v1/deletions                   run.session.control  { scope, … } → the completion record (server/sessions/
 *                                                                 deletion.js); only with RUN_SCOPED_DELETION=1, and
 *                                                                 `all` only from the person's own sign-in
 *
 * The still is the one exception to this API's "401 for a signed-out caller": anyone who is not the session's person,
 * or a first-party service holding run.session.read and naming them, gets the same 404 as a session that does not
 * exist. A picture of someone's desk must never confirm that it is there.
 *
 * A session is its person's: their own Network token, or a first-party service (svc:) holding the capability and
 * naming the person in X-OV-Subject (recorded as via). Anyone else's session is 404, never confirmed to exist. An app,
 * mod or agent token never opens a session for a person here.
 */
const express = require('express');
const { capabilities, http, ids } = require('openvibe-contracts');

const USER_SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const SESSION_RE = /^ses_[0-9A-HJKMNP-TV-Z]{26}$/;
const TASK_RE = /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/;

function sessionsRouter({ sessions, deletion = null, verifyFillToken = async () => null, grantOwnerOnly = false }) {
    const r = express.Router();
    const problem = (res, req, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });

    /** The person a call acts for, and the service it came through. → { owner: 'user:usr_…', via } or a sent problem (null). */
    function who(req, res, cap) {
        const p = req.principal || { kind: 'anonymous' };
        if (p.kind === 'anonymous') { problem(res, req, 401, 'token.required', `${cap} needs your OpenVibe sign-in, or a first-party service acting for you`); return null; }
        if (p.kind === 'user') return { owner: `user:${p.subject}`, via: null, actor: { kind: 'person', subject: p.subject } };
        const sub = String(p.sub || '');
        if (!sub.startsWith('svc:')) { problem(res, req, 403, 'capability.denied', 'a session is opened by its person, or by a first-party service acting for them'); return null; }
        const decision = capabilities.check(p.claims, cap);
        if (!decision.allowed) { problem(res, req, 403, decision.code || 'capability.denied', decision.reason || `${cap} not granted`); return null; }
        const subject = String(req.get('X-OV-Subject') || '').trim();
        if (!USER_SUBJECT.test(subject) || !ids.isSubjectId('user', subject)) { problem(res, req, 422, 'run.session.subject_required', 'a service opens a session for a person: X-OV-Subject usr_…'); return null; }
        return { owner: `user:${subject}`, via: `service:${sub.slice(4)}`, actor: { kind: 'ai', subject: sub } };
    }
    function mine(req, res, cap, allowGuest = false) {
        return sessionFor(req, res, who(req, res, cap), allowGuest);
    }
    async function sessionFor(req, res, w, allowGuest = false) {
        if (!w) return null;
        const id = String(req.params.id || '');
        const row = SESSION_RE.test(id) ? await sessions.get(id) : null;
        if (!row || (row.owner !== w.owner && !(allowGuest && w.actor.kind === 'person' && await sessions.isGuest(row, w.actor.subject)))) { problem(res, req, 404, 'run.session.not_found', 'no such session of yours'); return null; }
        return row;
    }
    /**
     * The still's own guard: the session's person, or a first-party service holding run.session.read and naming them.
     * Anyone else — including a signed-out visitor — gets 404, never 401/403: a still must not confirm a session exists.
     */
    async function mineStill(req, res) {
        const p = req.principal || { kind: 'anonymous' };
        const missing = () => { problem(res, req, 404, 'run.session.not_found', 'no such session'); return null; };
        let owner = null;
        if (p.kind === 'user') owner = `user:${p.subject}`;
        else if (p.kind === 'service') {
            const sub = String(p.sub || '');
            const subject = String(req.get('X-OV-Subject') || '').trim();
            if (sub.startsWith('svc:') && capabilities.check(p.claims, 'run.session.read').allowed && USER_SUBJECT.test(subject) && ids.isSubjectId('user', subject)) owner = `user:${subject}`;
        }
        if (!owner) return missing();
        const id = String(req.params.id || '');
        const row = SESSION_RE.test(id) ? await sessions.get(id) : null;
        if (!row || row.owner !== owner) return missing();
        return row;
    }
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((err) => {
        if (err && err.status && err.code) {
            if (err.retryAfterS) res.setHeader('Retry-After', String(err.retryAfterS));   // run.draining (server/drain.js)
            return problem(res, req, err.status, err.code, err.detail || err.message);
        }
        return next(err);
    });

    r.post('/sessions', wrap(async (req, res) => {
        const w = who(req, res, 'run.session.create');
        if (!w) return;
        // A desktop on OpenVibe's machines spends the person's own Vibes: only the person approves its price, with
        // their own token. A service acting for them (an AI among them) never says yes to spending for them.
        const approvedHour = req.query.approved_hour_nano;
        if (approvedHour !== undefined && w.actor.kind !== 'person') return problem(res, req, 403, 'run.session.consent_person_only', 'only the person approves what a desktop costs them, with their own sign-in');
        if (approvedHour !== undefined && typeof approvedHour !== 'string') return problem(res, req, 422, 'run.session.invalid', 'approved_hour_nano is one whole number of nano-USD an hour');
        const { row, created } = await sessions.create(w.owner, w.via, req.body && typeof req.body === 'object' ? req.body : {}, { pool: req.query.pool, strategy: req.query.strategy, template: req.query.template, actor: req.query.actor, approvedHour });
        res.status(created ? 201 : 200).json(sessions.present(row));
    }));
    // What a start would find, read before it: a person's own question, so a service naming nobody is refused, not asked
    // for a subject. The answer comes from the same lists and rules as a start (sessions.deskHosts) and holds nothing.
    r.get('/me/desk-hosts', wrap(async (req, res) => {
        const p = req.principal || { kind: 'anonymous' };
        if (p.kind !== 'anonymous' && p.kind !== 'user' && !String(req.get('X-OV-Subject') || '').trim()) return problem(res, req, 403, 'run.desk_hosts.person_only', 'the machines that would lend you a desk are read by you, or by a service acting for you');
        const w = who(req, res, 'run.session.create');
        if (!w) return;
        const kind = req.query.kind === undefined ? 'browser' : req.query.kind;
        if (kind !== 'browser' && kind !== 'desktop') return problem(res, req, 422, 'run.session.invalid', 'kind is browser or desktop');
        res.json(await sessions.deskHosts(w.owner, kind));
    }));
    r.get('/actor-profiles/:actor/sites', wrap(async (req, res) => {
        const w = who(req, res, 'run.session.read');
        if (w) res.json(await sessions.profileSites(w.owner, req.params.actor));
    }));
    r.delete('/actor-profiles/:actor/sites/:site', wrap(async (req, res) => {
        const w = who(req, res, 'run.session.control');
        if (w) res.json(await sessions.signOut(w.owner, req.params.actor, req.params.site));
    }));
    r.get('/sessions', wrap(async (req, res) => {
        const w = who(req, res, 'run.session.read');
        if (!w) return;
        const state = ['running', 'ended', 'all'].includes(String(req.query.state)) ? String(req.query.state) : 'running';
        const cursor = SESSION_RE.test(String(req.query.cursor || '')) ? String(req.query.cursor) : null;
        let taskId = null;
        if (Object.hasOwn(req.query, 'task_id')) {
            taskId = String(req.query.task_id || '');
            if (!TASK_RE.test(taskId)) return problem(res, req, 400, 'run.session.invalid', 'task_id must be a tsk_… task id');
        }
        const page = await sessions.list(w.owner, { state, limit: req.query.limit, cursor, taskId });
        res.json({ sessions: page.rows.map(sessions.present), next_cursor: page.next });
    }));
    r.get('/sessions/:id', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.read');
        if (row) res.json(req.query.explain === '1' ? { ...sessions.present(row), compute: row.compute_decision || null } : sessions.present(row));
    }));
    r.post('/sessions/:id/commands', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.control', true);
        if (!row) return;
        const w = who(req, res, 'run.session.control');
        if (!w) return;
        res.json(await sessions.act(row, req.body && typeof req.body === 'object' ? req.body : {}, w.actor));
    }));
    // Actor proxies the person's scoped page controls; the model's commands use the normal AI holder.
    r.post('/sessions/:id/person-commands', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.control');
        if (!row) return;
        const w = who(req, res, 'run.session.control');
        if (w.via && w.via !== 'service:actor') return problem(res, req, 403, 'capability.denied', 'Only Actor may pass on its person’s controls.');
        if (!req.body || req.body.kind !== 'input') return problem(res, req, 422, 'run.session.invalid', 'Use the mouse or keyboard.');
        res.json(await sessions.act(row, req.body, { kind: 'person', subject: w.owner.slice(5) }));
    }));
    r.post('/sessions/:id/profile/save', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.control');
        if (!row) return;
        // saveProfile answers only what it wrote; a computer that closed or keeps no sign-ins is its 409, not a success.
        const r = await sessions.saveProfile(row);
        res.json({ saved: true, complete: r.complete, kept: r.kept, dropped: r.dropped });
    }));
    r.post('/sessions/:id/fill-requests', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.control', true);
        if (!row) return;
        const w = who(req, res, 'run.session.control');
        if (!w) return;
        res.status(201).json(await sessions.createFillRequest(row, req.body && req.body.origin, w.actor));
    }));
    r.get('/sessions/:id/fill-requests/:requestId', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.control', true);
        if (!row) return;
        const w = who(req, res, 'run.session.control');
        if (!w) return;
        res.json(await sessions.getFillRequest(req.params.requestId, row.id, w.owner));
    }));
    r.post('/sessions/:id/control/request', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.control', true);
        if (!row) return;
        const w = who(req, res, 'run.session.control');
        if (!w) return;
        // RUN_SESSION_GRANT_OWNER_ONLY: an AI may ask for the desk but never takes it, not even once the person's hold
        // has lapsed to nobody; only the person's own grant hands it over.
        res.json({ lease: await sessions.requestControl(row, w.actor, { take: !(grantOwnerOnly && w.actor.kind === 'ai') }) });
    }));
    r.get('/sessions/:id/control', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.read', true);
        if (row) res.json({ lease: await sessions.controlLease(row) });
    }));
    r.get('/sessions/:id/timeline', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.read');
        if (row) res.json(await sessions.timeline(row, req.query.limit, req.query.before));
    }));
    r.get('/sessions/:id/snapshot', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.read');
        if (row) res.json(await sessions.snapshot(row));
    }));
    r.post('/sessions/:id/snapshot', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.control');
        if (row) res.status(201).json({ snapshot: await sessions.takeSnapshot(row) });
    }));
    // Restore opens a new (billable) session, so it needs the create scope, not merely control of the old one.
    r.post('/sessions/:id/snapshot/restore', wrap(async (req, res) => {
        // A restored desktop is a new desktop: the old session's approval is not carried over, and only the person
        // approves its price (?approved_hour_nano=, their own token), as on POST /sessions.
        const caller = who(req, res, 'run.session.create');
        if (!caller) return;
        const approvedHour = req.query.approved_hour_nano;
        if (approvedHour !== undefined && caller.actor.kind !== 'person') return problem(res, req, 403, 'run.session.consent_person_only', 'only the person approves what a desktop costs them, with their own sign-in');
        if (approvedHour !== undefined && typeof approvedHour !== 'string') return problem(res, req, 422, 'run.session.invalid', 'approved_hour_nano is one whole number of nano-USD an hour');
        const row = await sessionFor(req, res, caller);
        if (!row) return;
        const out = await sessions.restoreSnapshot(row, req.body && typeof req.body === 'object' ? req.body.snapshot_id : undefined, caller.via, { approvedHour });
        res.status(out.created === false ? 200 : 201).json({ ...sessions.present(out.row), snapshot: out.snapshot });
    }));
    r.post('/sessions/:id/control/grant', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.control');
        if (!row) return;
        // RUN_SESSION_GRANT_OWNER_ONLY: handing over the desk is the person's own act. A service naming them (svc:…,
        // X-OV-Subject) is refused before the lease is read, so it can never grant itself what the person took back.
        if (grantOwnerOnly && req.principal.kind !== 'user') return problem(res, req, 403, 'run.session.owner_only', 'Only the desk’s owner, signed in, can hand over its control.');
        const target = req.body && req.body.holder;
        res.json({ lease: await sessions.grantControl(row, target) });
    }));
    r.post('/sessions/:id/control/take', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.control');
        if (!row) return;
        res.json({ lease: await sessions.takeControl(row) });
    }));
    r.post('/sessions/:id/end', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.control');
        if (!row) return;
        const ended = await sessions.finish(row, 'ended', 'ended by its person');
        res.json(sessions.present(ended || row));
    }));
    // The newest frame of the session's desk (plan 2026-11-07: the live still). The bytes come from the desk's own
    // capture, through the session's lease, at most once a second and at most 640 px wide.
    r.get('/sessions/:id/still', wrap(async (req, res) => {
        const row = await mineStill(req, res);
        if (!row) return;
        const shot = await sessions.still(row);
        res.set('Cache-Control', 'private, no-store');
        res.set('X-Content-Type-Options', 'nosniff');
        res.set('Content-Type', shot.type);
        res.set('Content-Length', String(shot.bytes.length));
        // Plan item 170: a viewer skips a picture whose seq it already has, and says "nothing has loaded" when blank.
        // Each header is sent only when the desk said it; the curtain says none.
        const f = shot.frame;
        if (f) {
            res.set('X-OV-Frame-Seq', String(f.seq));
            if (typeof f.changed === 'boolean') res.set('X-OV-Frame-Changed', String(f.changed));
            if (typeof f.blank === 'boolean') res.set('X-OV-Frame-Blank', String(f.blank));
        }
        res.status(200).end(shot.bytes);
    }));
    // Curtain now: the privacy screen, so the next still is the curtain picture and never the desk.
    r.post('/sessions/:id/curtain', wrap(async (req, res) => {
        const row = await mine(req, res, 'run.session.control');
        if (!row) return;
        const up = req.body && typeof req.body === 'object' && typeof req.body.up === 'boolean' ? req.body.up : null;
        if (up === null) return problem(res, req, 422, 'run.session.invalid', 'up is true (raise the curtain) or false (lift it)');
        const saved = await sessions.setCurtain(row, up);
        res.json(sessions.present(saved));
    }));
    if (deletion) r.post('/deletions', wrap(async (req, res) => {
        const w = who(req, res, 'run.session.control');
        if (!w) return;
        if (req.body && req.body.scope === 'all' && w.via) return problem(res, req, 403, 'run.deletion.person_only', 'Only you can delete everything, from your own sign-in.');
        res.json(await deletion.run(w.owner, req.body));
    }));
    return r;
}

/** Dock auth is deliberately isolated to Companion approval endpoints and runs before general user auth. */
function fillApprovalRouter({ sessions, verifyFillToken }) {
    const r = express.Router();
    const problem = (res, req, status, code, detail) => http.sendProblem(res, status, code, { detail, ctx: req.ov });
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((err) => {
        if (err && err.status && err.code) return problem(res, req, err.status, err.code, err.detail || err.message);
        return next(err);
    });
    async function whoFill(req, res) {
        const token = String(req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
        const claims = await verifyFillToken(token);
        if (!claims) { problem(res, req, 401, 'capability.denied', 'Companion sign-in with run.fill.approve is required'); return null; }
        return { owner: `user:${claims.subject_id}` };
    }
    r.get('/fill-requests', wrap(async (req, res) => {
        const w = await whoFill(req, res); if (!w) return;
        res.json({ requests: await sessions.listFillRequests(w.owner) });
    }));
    r.post('/fill-requests/:id/grant', wrap(async (req, res) => {
        const w = await whoFill(req, res); if (!w) return;
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (body.request_id !== req.params.id) return problem(res, req, 422, 'run.fill.request_id', 'request_id must match the route');
        res.json(await sessions.approveFill(req.params.id, body.envelope, w.owner));
    }));
    r.post('/fill-requests/:id/decline', wrap(async (req, res) => {
        const w = await whoFill(req, res); if (!w) return;
        res.json(await sessions.decideFill(req.params.id, 'declined', w.owner));
    }));
    return r;
}

module.exports = { sessionsRouter, fillApprovalRouter };
