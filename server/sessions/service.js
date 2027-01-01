'use strict';

/**
 * Run sessions (contracts 0.223.0, the Desks plan's D6): a browser desk Run places for one person and OpenVibe.Bot
 * leases to it (server/sessions/desks.js).
 *
 *   create(owner, via, body)        a validated run.session-create-request@1 → { row, created } (state placing)
 *   act(row, cmd)                   one run.session-control-request@1 on its desk → run.session-control-result@1
 *   finish(row, reason, detail)     end it: the desk stopped, the lease given back, the last desk time metered
 *   tick()                          one pass over the open sessions: place the ones placing, end the ones past their
 *                                   ttl_s or idle_s or whose desk went away, meter running desk time a minute at a time
 *   start() / stop()                the tick on its interval (server/index.js; nothing runs at module load)
 *
 * PLACEMENT. The request's own machine (one of the person's, where they let agents work) or nowhere. Otherwise the
 * hosts Bot lists for the person that are online with room, in the trust classes the requirements allow (default
 * first-party then community; user-owned only when the requirements name it): user-owned first, then first-party,
 * partner, community, and the most free desks first within a class. A host that turns out to be full is skipped and
 * the next one tried; with none the session waits placing until its ttl_s, then ends unplaceable. A host that is not
 * the person's own counts only when it sandboxes every desk (Bot's shared): never a bare desktop in its place.
 *
 * METERING. One platform.usage-sample@1 per minute of desk time (run:<session>:<minute>, quantity 60; the last one
 * the remainder), service run, operation browser.desk, unit s, written in the transaction that records it, into
 * run_usage_outbox (Run's usage relay posts it to Billing, server/jobs/usage.js). EVENTS: run.session.started when
 * the desk answered, run.session.ended when it ended, in run_events_outbox, in the same transaction.
 */
const crypto = require('crypto');
const contracts = require('openvibe-contracts');
const store = require('./store');
const { createDrain } = require('../drain');
const { parseOrigins } = require('./origins');
const curtain = require('./curtain');
const usage = require('../jobs/usage');
const erasedSubjects = require('../jobs/erased-subjects');
const { TABLE: EVENTS_TABLE, ACTOR } = require('../events/outbox');

const TRUST_ORDER = ['user-owned', 'first-party', 'partner', 'community'];
// Official desk hosts by default; community ones only for a person who chose them (12-13, server/placement-choices.js).
const DEFAULT_TRUST = ['first-party'];
// The only hosts a saved profile's raw session storage may reach (and the only ones whose session storage is saved).
const PROFILE_SESSION_TRUST = ['user-owned', 'first-party'];
const STARTING_STALE_MS = 60_000;
const DESK_CLEANUP_RETRY_MS = 60_000;
// A desk that will not close is tried this many times, each wait twice the last (1, 2, 4, 8, 15 min), then given up:
// about half an hour in all. The session's status says so the whole time (store.present).
const DESK_CLEANUP_TRIES = 6;
const DESK_CLEANUP_MAX_WAIT_MS = 15 * 60_000;
const cleanupWait = (tries) => Math.min(DESK_CLEANUP_RETRY_MS * 2 ** (tries - 1), DESK_CLEANUP_MAX_WAIT_MS);
const SESSIONS_PER_TICK = 200;
const DUE_PER_LANE = 32;
const DUE_CONCURRENCY = 8;
const { ttlDeadline, idleDeadline, deskDeadline, dueExpiry, dueLease, noteLeaseCheck } = store.maintenance;
const OPERATION = 'browser.desk';
// A whole desktop's time (contracts 0.433.0, 2026-11-14) is its own operation: a desktop costs a host about twice a browser.
const OPERATION_DESKTOP = 'desktop.desk';
const SOURCE = 'openvibe-run.session';
// The still (plan 2026-11-07): one frame a second at most, never wider than 640 px. The desk's own capture is
// reused — the same screen command Actor's computer tools and the agent stream's frames come from — and the answer
// is cached for the second, so a page refreshing every two seconds asks the desk at most once per second.
const STILL_MIN_MS = 1000;
const STILL_WIDTH = 640;

// Plan 282: a machine is picked by its id, but a person tells their machines apart by name. When the asked machine's
// name (case and extra spaces ignored) is also another of the person's machines' name, Run refuses instead of
// guessing, the same as OpenVibe.Computer's start card, so a caller of the API gets the same protection.
// Names that look the same are the same name, folded as OpenVibe.Computer's start card folds them: Unicode-equivalent
// spellings and full-width letters (NFKC), marks that draw nothing (format and control characters, default-ignorable
// code points), case and runs of spaces. A name of only such marks is no name: that machine is asked by its id alone.
// A blank that still takes room (the braille blank, the Hangul fillers) reads as a space there, never as nothing.
const UNSEEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const BLANK = /[\u115F\u1160\u2800\u3164\uFFA0]/gu;
const nameKey = (n) => (typeof n === 'string' ? n.normalize('NFKC').replace(BLANK, ' ').replace(UNSEEN, '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFKC') : '');
const shownName = (n) => Array.from(n.replace(BLANK, ' ').replace(UNSEEN, '').replace(/\s+/g, ' ').trim()).slice(0, 80).join('');
function sharedName(hosts, machine) {
    const own = (hosts || []).filter((h) => h && h.trust === 'user-owned' && !h.shared && typeof h.machine_id === 'string');
    const asked = own.find((h) => h.machine_id === machine);
    const key = asked && nameKey(asked.name);
    if (!key) return null;
    return own.some((h) => h.machine_id !== machine && nameKey(h.name) === key) ? shownName(asked.name) : null;
}
// Bot lists for each kind only the machines that run it, so a twin that runs only the other kind is in the other list.
const otherKind = (kind) => (kind === 'desktop' ? 'browser' : 'desktop');
// The request waits this long at most for Bot's lists; past it, placement makes the same check before any lease.
const MACHINE_CHECK_MS = 3000;
// How long one read of a person's desk-host list from Bot is used again (placement and GET /me/desk-hosts alike).
const HOST_CACHE_MS = 5000;
const AMBIGUOUS = (name) => `Two of your machines are named "${name}". Rename one in OpenVibe.Link, then ask again.`;

/**
 * What the desk said about its picture (plan item 170, Link's `frame`): `seq` counts the different pictures this run of
 * the desk has shown, `changed` says whether this one differs from the last, `blank` whether it is one flat colour.
 * Only well-formed fields pass; anything else is dropped, and a desk that sends no `frame` gets none (null).
 */
function frameOf(f) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
    if (!Number.isSafeInteger(f.seq) || f.seq < 0) return null;
    const out = { seq: f.seq };
    if (typeof f.changed === 'boolean') out.changed = f.changed;
    if (typeof f.blank === 'boolean') out.blank = f.blank;
    return out;
}

/** A run.session.* event for the row, in the caller's transaction t (one row per session and event). */
async function sessionEvent(t, outbox, row, event, at) {
    const payload = store.present(row, at, { cleanup: false });   // an event is kept: no note that soon goes stale
    contracts.assertValid(`${event}@1`, payload);
    const prepared = outbox.events.prepare({
        event_type: event, version: 1, source: 'run', actor: ACTOR, timestamp: new Date(at).toISOString(),
        subject: { type: 'session', id: row.id }, visibility: 'internal', priority: 'low', payload,
    }, { now: at });
    contracts.assertValid('events.event-envelope@1', prepared);
    await t.maybe(`INSERT INTO ${EVENTS_TABLE} (event_id, envelope, created_at) VALUES ($1, $2, $3) ON CONFLICT (event_id) DO NOTHING RETURNING id`,
        [`run:${row.id}:${event}`, JSON.stringify(prepared), at]);
}

/** Queue the session's desk time not yet metered at `at`: whole minutes, with `final` the remainder too. → minutes metered */
async function meterSession(t, row, at, { final = false } = {}) {
    if (row.started_at == null || !row.machine) return row.metered_minutes || 0;
    const secs = store.deskSeconds(row, at);
    const whole = Math.floor(secs / 60);
    const readings = [];
    const one = (n, quantity) => {
        const key = `run:${row.id}:${n}`;
        return { id: key, idempotency_key: key, service: usage.SERVICE, operation: row.kind === 'desktop' ? OPERATION_DESKTOP : OPERATION, unit: 's', quantity,
            at: new Date(row.started_at + n * 60_000).toISOString(), source: SOURCE, subject: row.owner, node: row.machine };
    };
    for (let n = row.metered_minutes || 0; n < whole; n++) readings.push(one(n, 60));
    let metered = Math.max(row.metered_minutes || 0, whole);
    const rest = Math.round((secs - whole * 60) * 10) / 10;
    if (final && rest > 0 && metered === whole) { readings.push(one(whole, rest)); metered = whole + 1; }
    if (readings.length) await usage.enqueue(t, readings, at);
    return metered;
}

/**
 * Inside the account erasure's transaction (server/account-data.js): every open session of these owners ends now, as
 * finish() ends one, without saving its sign-ins (they leave with the account). Its last desk time is metered and
 * run.session.ended written with it (`outbox` given). A desk Bot may hold is left to the desk cleanup lane, due at
 * once (a start once it is stale, as finish() waits for one), which ends it on its machine; a placement or a start that
 * read the row before this finds it ended and gives its desk back (store.update's guard, startLeasedDesk()). Billing
 * then settles or releases a desktop's hold from the ended row (billing.js settleDue), and no lane places, extends,
 * meters or saves it any more. → rows ended
 */
async function endOpenOf(t, owners, at, { outbox = null, detail = 'its account was deleted' } = {}) {
    const open = await t.many("SELECT id FROM run_sessions WHERE owner = ANY($1::text[]) AND state <> 'ended' ORDER BY created_at, id", [owners]);
    let n = 0;
    for (const { id } of open) {
        const fresh = await store.lock(t, id);
        if (!fresh || fresh.state === 'ended') continue;
        const ended = { ...fresh, state: 'ended', ended_at: at, end_reason: 'ended', end_detail: detail };
        const metered = await meterSession(t, ended, at, { final: true });
        const saved = await store.update(t, id, { state: 'ended', ended_at: at, end_reason: 'ended', end_detail: detail, metered_minutes: metered,
            // As finishLocked(): a start Bot may have taken without answering yet is cleaned up once it is stale.
            desk_cleanup_after: fresh.machine && fresh.desk ? (fresh.state === 'starting' ? at + STARTING_STALE_MS : at) : (fresh.desk_cleanup_after ?? null), updated_at: at,
            ...(fresh.restore_profile_digest != null ? { restore_profile_digest: null } : {}) }, fresh);
        if (!saved) continue;
        if (outbox) await sessionEvent(t, outbox, saved, 'run.session.ended', at);
        n++;
    }
    return n;
}

/**
 * A lease change in the caller's transaction, with the session-row lock held: the row's lease, its
 * run.session.control_lease_changed (`outbox` given) and its timeline line, all at `at`. → the lease
 */
async function writeLease(t, outbox, row, lease, reason, at) {
    contracts.assertValid('common.control-lease@1', lease);
    await store.update(t, row.id, { control_lease: lease, updated_at: at });
    if (outbox) {
        const prepared = outbox.events.prepare({
            event_type: 'run.session.control_lease_changed', version: 1, source: 'run', actor: ACTOR,
            timestamp: new Date(at).toISOString(), subject: { type: 'session', id: row.id },
            visibility: 'internal', priority: 'low', payload: { session_id: row.id, reason, lease },
        }, { now: at });
        contracts.assertValid('events.event-envelope@1', prepared);
        await t.maybe(`INSERT INTO ${EVENTS_TABLE} (event_id, envelope, created_at) VALUES ($1, $2, $3) ON CONFLICT (event_id) DO NOTHING RETURNING id`,
            [`run:${row.id}:control-lease:${lease.seq}`, JSON.stringify(prepared), at]);
    }
    await t.maybe(`INSERT INTO run_session_actions (session_id,command_id,kind,action,actor_kind,actor_subject,result,created_at)
        VALUES ($1,$2,'control',$3,$4,$5,'ack',$6) RETURNING id`, [row.id,`control:${lease.seq}`,reason,lease.holder.kind,lease.holder.subject || '',at]);
    return lease;
}

/**
 * Inside the erasure's transaction (server/account-data.js, account deletion and scoped deletion's `all`): a session of
 * someone else whose controls one of these people (bare usr_ ids) holds as a guest goes back to its owner, as scoped
 * deletion's `view` takes it back: its lease no longer names them, and a command of theirs still on its way finds a new
 * epoch (verifyController). An ended session's stored lease says nobody, as controlLease() already answers for it.
 * → sessions handed back
 */
async function handBackOf(t, subjects, at, { outbox = null } = {}) {
    if (!subjects.length) return 0;
    const forms = subjects.map((s) => `user:${s}`);
    const held = await t.many(`SELECT id FROM run_sessions WHERE control_lease->'holder'->>'kind' = 'person'
        AND control_lease->'holder'->>'subject' = ANY($1::text[]) AND NOT (owner = ANY($2::text[])) ORDER BY id`, [subjects, forms]);
    let n = 0;
    for (const { id } of held) {
        const fresh = await store.lock(t, id);
        const lease = fresh && fresh.control_lease;
        if (!lease || !lease.holder || lease.holder.kind !== 'person' || !subjects.includes(lease.holder.subject) || forms.includes(fresh.owner)) continue;
        const owner = String(fresh.owner || '');
        const person = /^user:usr_/.test(owner) && fresh.state !== 'ended';
        const next = { ...lease, holder: person ? { kind: 'person', subject: owner.slice(5) } : { kind: 'nobody', subject: null },
            since_ms: at, expires_ms: person ? at + 60_000 : null, seq: lease.seq + 1 };
        if (fresh.state === 'ended') {
            contracts.assertValid('common.control-lease@1', next);
            await t.exec('UPDATE run_sessions SET control_lease = $2::jsonb WHERE id = $1', [id, JSON.stringify(next)]);
        } else await writeLease(t, outbox, fresh, next, person ? 'owner_take_back' : 'expired', at);
        n++;
    }
    return n;
}

class SessionError extends Error {
    constructor(status, code, detail) { super(detail || code); this.status = status; this.code = code; this.detail = detail; }
}

function createSessions({ config, db, desks, outbox, now = () => Date.now(), log = console, broker = null, notifyFill = async () => {}, choices = null, billing = null, drain = createDrain() }) {
    const placementChoices = choices || require('../placement-choices').createPlacementChoices({ db, now });
    const money = billing || require('./billing').createDesktopBilling({ config, db, now, log });
    const profiles = require('./profiles').createProfiles({ config, db, now, log });
    const categories = require('./profile-categories');
    const cfg = config.sessions || {};
    const tickMs = cfg.tickMs || 2000;
    const leaseCheckMs = cfg.leaseCheckMs || 30_000;
    const maxOpen = cfg.maxOpen || 3;
    let timer = null;
    let running = null;
    let expiring = null;
    let renewing = null;
    let charging = null;
    let stopping = false;
    let sweep = null;  // the cutoff and last key only; never retain a session row across ticks
    let again = null;
    const hostCache = new Map();   // subject → { at, hosts }
    const stills = new Map();      // session id → { at, bytes, type, width, height, frame } (one second)
    const pending = new Map();     // session id → Promise of the frame being captured
    const stillTurn = new Map();   // session id → a number moved on by each curtain, fill or Stop: a capture begun before it is not shown
    const turnStill = (id) => { stills.delete(id); stillTurn.set(id, (stillTurn.get(id) || 0) + 1); if (stillTurn.size > 1000) stillTurn.delete(stillTurn.keys().next().value); };
    const stillWarned = new Set(); // "session code" already logged: why a desk sent no picture, once each
    const fills = new Map();       // session id → active blind fill id; credential data is never held here

    const bare = (owner) => String(owner).replace(/^user:/, '');

    // ── events and usage, inside the caller's transaction (sessionEvent and meterSession below) ────────────────
    const emit = (t, row, event) => sessionEvent(t, outbox, row, event, now());
    /** Queue the desk time not yet metered: whole minutes, and with `final` the remainder too. → minutes now metered */
    const meter = (t, row, opts) => meterSession(t, row, now(), opts);

    // ── create, act, finish ───────────────────────────────────────────────────────────────────────────────────
    /** A new session is an admission: pending in the drain (server/drain.js) until its row is written or refused. */
    function create(owner, via, body, compute = {}) {
        return drain.admit(() => createAdmitted(owner, via, body, compute));
    }
    async function createAdmitted(owner, via, body, compute) {
        if (compute.pool && (typeof compute.pool !== 'string' || !/^[a-z0-9-]{1,40}$/.test(compute.pool))) throw new SessionError(422, 'run.compute.pool', 'invalid compute pool');
        const pool = compute.pool || null;
        const strategy = compute.strategy || null;
        const template = compute.template || 'browser';
        if (!['browser', 'kept-browser', 'throwaway'].includes(template)) throw new SessionError(422, 'run.session.template', 'template must be browser, kept-browser or throwaway');
        const actorId = compute.actor || null;
        if (actorId && !/^act_[0-9A-HJKMNP-TV-Z]{26}$/.test(actorId)) throw new SessionError(422, 'run.profile.invalid', 'Choose a valid Actor.');
        if (template === 'kept-browser' && !actorId) throw new SessionError(503, 'run.profile.unavailable', 'Saved sign-ins need an Actor and Run’s durable signing key.');
        if (actorId && template !== 'kept-browser') throw new SessionError(422, 'run.profile.invalid', 'An Actor uses a kept browser.');
        if (strategy && !require('openvibe-sdk/compute').STRATEGIES.includes(strategy)) throw new SessionError(422, 'run.compute.strategy', 'unknown compute strategy');
        if (strategy && !pool) throw new SessionError(422, 'run.compute.pool', 'a strategy requires a compute pool');
        const internalOrigins = Object.hasOwn(compute, 'origins');
        let taskOrigins;
        try { taskOrigins = parseOrigins(internalOrigins ? compute.origins : body.origins); }
        catch (e) { throw new SessionError(422, 'run.session.invalid', e.message); }
        const { origins: _boundary, ...contractBody } = body;
        const v = contracts.validate('run.session-create-request@1', contractBody);
        if (!v.valid) throw new SessionError(422, 'run.session.invalid', `invalid session request: ${(v.errors && v.errors[0] && v.errors[0].message) || 'bad value'}`.slice(0, 300));
        // A whole desktop (contracts 0.433.0): screen and input only, so no browser profile to keep and no origin list
        // a browser could hold to.
        const kind = body.kind === 'desktop' ? 'desktop' : 'browser';
        if (kind === 'desktop' && template !== 'browser') throw new SessionError(422, 'run.session.template', 'a desktop keeps no browser profile: leave out the template and the Actor');
        if (kind === 'desktop' && taskOrigins !== null) throw new SessionError(422, 'run.session.invalid', 'a desktop cannot hold a browser origin list');
        // The most an hour the person approved for a desktop on OpenVibe's machines (server/sessions/billing.js); without
        // it no desktop is placed on a machine that charges.
        const approvedHour = compute.approvedHour == null ? null : String(compute.approvedHour);
        if (approvedHour !== null && (kind !== 'desktop' || !require('./billing').validHour(approvedHour))) throw new SessionError(422, 'run.session.invalid', 'approved_hour_nano is the most an hour you pay for a desktop, in whole nano-USD');
        const digest = store.digestOf({ ...body, compute_pool: pool, compute_strategy: strategy, template, actor_id: actorId, ...(approvedHour !== null ? { approved_hour_nano: approvedHour } : {}) });
        // A repeat of a session already made is the row's answer (or 409 for other work under its key) before anything
        // that depends on Run's state now: a pool, the broker, saved sign-ins or origins being unavailable, or a drain.
        const repeat = (earlier) => {
            if (earlier.request_digest !== digest) throw new SessionError(409, 'run.idempotency.conflict', 'that idempotency key was used with another request');
            return earlier;
        };
        if (body.idempotency_key) {
            const earlier = await db.maybe('SELECT * FROM run_sessions WHERE owner = $1 AND idempotency_key = $2', [owner, body.idempotency_key]);
            if (earlier) return { row: await store.get(db, repeat(earlier).id), created: false };
        }
        if (template === 'kept-browser' && !profiles.enabled) throw new SessionError(503, 'run.profile.unavailable', 'Saved sign-ins need an Actor and Run’s durable signing key.');
        if (pool) { if (!broker) throw new SessionError(503, 'run.compute.off'); await broker.poolConfig(pool); }
        if (!internalOrigins && Object.hasOwn(body, 'origins') && !cfg.originsEnabled) throw new SessionError(403, 'run.session.origins_disabled', 'Task origin boundaries are not enabled here yet.');
        if (body.machine && desks.enabled) {
            // Bot not answering, or not in time, is no refusal here: placement asks again and checks the same thing
            // before any lease.
            const hosts = await ownLists(bare(owner), kind);
            const name = hosts && sharedName(hosts, body.machine);
            if (name) throw new SessionError(409, 'run.session.machine_ambiguous', AMBIGUOUS(name));
        }
        if ((await store.openCount(db, owner)) >= maxOpen) throw new SessionError(429, 'run.session.limit', `at most ${maxOpen} sessions at once: end one first`);
        const at = now();
        const id = store.newSessionId();
        const row = {
            id, owner, via: via || null, kind, state: 'placing',
            width: body.width || 1280, height: body.height || 800, ttl_s: body.ttl_s || 3600, idle_s: body.idle_s || 900,
            compute_pool: pool, compute_strategy: strategy, compute_decision: null, template, actor_id: actorId, machine_asked: body.machine || null, requirements: body.requirements || null, idempotency_key: body.idempotency_key || null,
            request_digest: digest, reasons: [], task_id: body.task_id || null, curtain: false, task_origins: taskOrigins, billing_max_hour_nano: approvedHour,
            ...(compute.restoreProfileDigest ? { restore_profile_digest: compute.restoreProfileDigest } : {}),
            control_lease: { thing: `run.session:${id}`, holder: { kind: 'person', subject: bare(owner) }, since_ms: at, expires_ms: at + 60_000, watchers: [], seq: 1 },
            created_at: at, updated_at: at,
        };
        let out;
        try {
            out = await db.tx(async (t) => {
                // A person whose account was erased in the last two hours gets no new session: their sign-in Network signed
                // before the deletion is still within its lifetime, and a service naming them is not checked with
                // Network at all. The mark's shared lock is held until this row commits, so an erasure either ends the
                // row written here (endOpenOf) or runs first and this insert is refused (server/jobs/erased-subjects.js).
                if (await erasedSubjects.erased(t, owner)) throw new SessionError(403, 'run.session.account_deleted', 'the person this session is for has deleted their account');
                const made = await store.insert(t, row);
                // While Run drains (server/drain.js) a new session is refused here, in the transaction that wrote its row and
                // after the insert settled, so a drain that began while anything above awaited rolls the row back. A key
                // another request took meanwhile is not new work: it is that row's repeat (or 409), drain or not.
                if (made.created) drain.refuseNew();
                return made;
            });
        } catch (e) { if (e.code === '23505' && actorId) throw new SessionError(409, 'run.profile.busy', 'This Actor already has an open computer.'); throw e; }
        if (!out.row && actorId) throw new SessionError(409, 'run.profile.busy', 'This Actor already has an open computer.');
        if (!out.created && out.row) return { row: await store.get(db, repeat(out.row).id), created: false };
        if (out.created) setImmediate(() => { tick().catch((e) => log.warn(`[Run] session tick: ${e.message}`)); });
        return out;
    }

    async function finish(row, reason, detail = null, options = {}) {
        return row && row.actor_id ? profiles.lock(row.owner, row.actor_id, async () => finishLocked(await store.get(db, row.id), reason, detail, options)) : finishLocked(row, reason, detail, options);
    }
    /** Close the session's desk now. → true once Bot no longer holds this session's desk (ended, or another session's
     *  lease is there now). → false when Bot did not confirm it; an ended row then keeps the desk for the bounded
     *  cleanup lane, so the failed close is retried and shows in the session's status until it is done.
     *  Only Bot's own bot.lease_not_found counts as closed (exactAbsence, as in the lane): a host whose Link is not
     *  connected answers 404 bot.device_not_found and keeps its lease, so that is a close still to do. */
    async function releaseDesk(row) {
        try { await desks.end(row.machine, row.desk, bare(row.owner), { expectedSession: row.id, exactAbsence: true }); return true; }
        catch (e) {
            log.warn(`[Run] session ${row.id}: the desk did not end cleanly (${e.code || e.message})`);
            if (e.code === 'run.session.other_lease') return true;
            await store.retainDeskCleanup(db, row, now() + DESK_CLEANUP_RETRY_MS).catch(() => {});
            return false;
        }
    }
    // A probe of a running desk (the lease check, the still, a command) asks Bot for an exact answer. Only Bot's own
    // 404 bot.lease_not_found says the lease is gone. Any other 404 (bot.device_not_found: the host is offline or no
    // longer lent to the person) leaves the lease on the machine. The session still ends host_lost, so its time stops,
    // but its desk is kept for the bounded cleanup lane until that desk's close is confirmed.
    const hostUnreachable = (e) => Boolean(e) && e.name === 'DeskError' && e.status === 404;
    // Sessions whose running desk this process is closing now (Stop, its time, a hold it could not keep): from the close
    // until that end is written, a probe finds the lease gone because of the close, not because the machine lost it, and
    // the close writes how the session ended. → null then, as for a session already ended.
    const closing = new Set();
    function hostLost(row, { unreachable = false, expectedLease = null } = {}) {
        if (closing.has(row.id)) return Promise.resolve(null);
        return finish(row, 'host_lost', unreachable ? 'its machine can no longer be reached' : 'its machine no longer holds the desk',
            { release: false, keepDesk: unreachable, expectedLease });
    }
    // retryRelease (scoped deletion): a running desk Bot did not confirm ending is queued for the cleanup lane due now,
    // not after the usual wait, so Run keeps the tuple and ends it soon instead of forgetting it.
    async function finishLocked(row, reason, detail = null, { release = true, save = true, retryRelease = false, keepDesk = false, expectedLease = null, expectedPlacement = null } = {}) {
        if (!row || row.state === 'ended') return row;
        if (expectedPlacement && (!samePlacement(row, expectedPlacement) || row.state !== expectedPlacement.state)) return row;
        const running = row.state === 'running';
        const closes = release && running && row.machine && row.desk && desks.enabled && !closing.has(row.id);
        if (closes) closing.add(row.id);
        try { return await closeAndEnd(row, reason, detail, { release, save, retryRelease, keepDesk, expectedLease, expectedPlacement, running }); }
        finally { if (closes) closing.delete(row.id); }
    }
    async function closeAndEnd(row, reason, detail, { release, save, retryRelease, keepDesk, expectedLease, expectedPlacement, running }) {
        let closeFailed = false;
        if (release && running && row.machine && row.desk && desks.enabled) {
            if (row.actor_id && save) {
                try { const note = categories.notice(await saveProfile(row, true)); if (note) detail = detail ? `${detail}. ${note}` : note; } catch { detail = 'The last sign-in changes could not be saved; the earlier saved copy is kept.'; }
            }
            closeFailed = !await releaseDesk(row);
        }
        const stopped = await db.tx(async (t) => {
            const fresh = await store.lock(t, row.id);
            if (!fresh || fresh.state === 'ended') return fresh;
            if (expectedPlacement && (!samePlacement(fresh, expectedPlacement) || fresh.state !== expectedPlacement.state)) return fresh;
            if (expectedLease && (!samePlacement(fresh, row) || !sameEpoch(leaseOf(fresh), expectedLease))) return fresh;
            const ended = { ...fresh, state: 'ended', ended_at: now(), end_reason: reason, end_detail: detail ? String(detail).slice(0, 500) : null };
            const metered = await meter(t, ended, { final: true });
            // Stop may not have seen a POST which Bot has accepted but not answered. Preserve the
            // terminal tuple and arrange a delayed, durable cleanup as well as the immediate attempt.
            // A running desk Bot did not confirm closed is kept the same way, so the failed close is retried.
            const cleanupAt = release && fresh.state === 'starting' && fresh.machine && fresh.desk ? ended.ended_at + STARTING_STALE_MS
                : (closeFailed || keepDesk) && samePlacement(fresh, row) && fresh.machine && fresh.desk ? ended.ended_at + (retryRelease ? 0 : DESK_CLEANUP_RETRY_MS) : null;
            const saved = await store.update(t, row.id, { state: 'ended', ended_at: ended.ended_at, end_reason: reason, end_detail: ended.end_detail, metered_minutes: metered, desk_cleanup_after: cleanupAt, updated_at: now(),
                ...(fresh.restore_profile_digest != null ? { restore_profile_digest: null } : {}) });
            turnStill(row.id);
            await emit(t, saved, 'run.session.ended');
            return saved;
        });
        // A placement may acquire its machine after Stop reads the row. Mark it terminal before
        // attempting cleanup: a later successful Bot reply will then clean up its own lease.
        if (release && !running && stopped?.state === 'ended' && stopped.machine && stopped.desk && desks.enabled) await releaseDesk(stopped);
        // A desktop on OpenVibe's machines: charge the minutes just metered, or give the hold back (server/sessions/billing.js).
        if (stopped?.state === 'ended' && (stopped.billing_state === 'quoted' || stopped.billing_state === 'held')) await money.settle(stopped).catch((e) => log.warn(`[Run] session ${row.id}: the desktop settle will be tried again (${e.code || e.message})`));
        return stopped;
    }

    const HOLDER_MS = 60_000;
    const ownerHolder = (row) => ({ kind: 'person', subject: bare(row.owner) });
    const sameHolder = (a, b) => Boolean(a && b && a.kind === b.kind && a.subject === b.subject);
    function actorHolder(actor, row) {
        if (!actor) return ownerHolder(row);
        if (actor.kind === 'person') return { kind: 'person', subject: String(actor.subject || bare(row.owner)) };
        const kind = actor.kind === 'ai' ? 'ai' : null;
        const subject = String(actor.subject || '').trim().slice(0, 200);
        if (!kind || !subject) throw new SessionError(403, 'run.session.control_holder', 'the caller is not a named controller');
        return { kind, subject };
    }
    const leaseOf = (row) => row.control_lease || { thing: `run.session:${row.id}`, holder: ownerHolder(row), since_ms: Number(row.created_at), expires_ms: Number(row.created_at) + HOLDER_MS, watchers: [], seq: 1 };
    const sameEpoch = (a, b) => a.seq === b.seq && sameHolder(a.holder, b.holder);
    const samePlacement = (a, b) => a && a.owner === b.owner && a.machine === b.machine && a.desk === b.desk;
    const expired = (lease) => lease.expires_ms != null && lease.expires_ms <= now();
    const fillActiveSql = "SELECT id FROM run_session_fill_requests WHERE session_id = $1 AND (state IN ('pending','running') OR (state IN ('ok','failed','expired') AND resumed_at IS NULL)) LIMIT 1";
    const noControl = () => new SessionError(403, 'run.session.control_held', 'only the current control holder may send commands');
    const notRunning = () => new SessionError(409, 'run.session.not_running', 'the session has ended or its desk is not running');
    const fillActive = () => new SessionError(423, 'run.fill.in_progress', 'control is paused while a sign-in fill is active');

    // Call only while holding the session-row lock. This sequences the lease and its audit
    // together; a stale caller cannot write a second holder with the same sequence.
    async function persistLease(t, row, lease, reason) {
        return writeLease(t, outbox, row, lease, reason, now());
    }
    async function expireLocked(t, row) {
        const lease = leaseOf(row);
        if (row.state === 'ended') return { ...lease, holder: { kind: 'nobody', subject: null }, since_ms: row.ended_at, expires_ms: null };
        if (!expired(lease)) return lease;
        return persistLease(t, row, { ...lease, holder: { kind: 'nobody', subject: null }, since_ms: now(), expires_ms: null, seq: lease.seq + 1 }, 'expired');
    }
    async function controlLease(row) {
        const lease = leaseOf(row);
        contracts.assertValid('common.control-lease@1', lease);
        if (row.state === 'ended') return { ...lease, holder: { kind: 'nobody', subject: null }, since_ms: row.ended_at, expires_ms: null };
        if (!expired(lease)) return lease;
        return db.tx(async (t) => {
            const fresh = await store.lock(t, row.id);
            if (!fresh) throw notRunning();
            return expireLocked(t, fresh);
        });
    }
    async function changeControl(row, change) {
        const expected = leaseOf(row);
        return db.tx(async (t) => {
            const fresh = await store.lock(t, row.id);
            if (!fresh || fresh.state === 'ended') throw notRunning();
            if (!sameEpoch(leaseOf(fresh), expected)) throw new SessionError(409, 'run.session.control_changed', 'control changed; check the current controller and try again');
            if (await t.maybe(fillActiveSql, [row.id])) throw fillActive();
            return change(t, fresh, await expireLocked(t, fresh));
        });
    }
    // take: false (RUN_SESSION_GRANT_OWNER_ONLY for an AI) only asks: the request is recorded, the lease never moves.
    async function requestControl(row, actor, { take = true } = {}) {
        return changeControl(row, async (t, fresh, current) => {
            const target = actorHolder(actor, fresh);
            // A guest asks only while their share lasts: one erased or withdrawn after the route's guest check neither
            // takes the desk nor is named in a request.
            if (target.kind === 'person' && target.subject !== bare(fresh.owner)
                && !await t.maybe('SELECT 1 FROM run_session_control_guests WHERE session_id = $1 AND subject = $2 FOR SHARE', [fresh.id, target.subject])) throw noControl();
            if (sameHolder(current.holder, target)) return current;
            if (current.holder.kind !== 'nobody' || !take) {
                const prepared = outbox.events.prepare({ event_type: 'run.session.control_requested', version: 1, source: 'run', actor: ACTOR,
                    timestamp: new Date(now()).toISOString(), subject: { type: 'session', id: row.id }, visibility: 'internal', priority: 'low',
                    payload: { session_id: row.id, requester: target } }, { now: now() });
                await t.maybe(`INSERT INTO ${EVENTS_TABLE} (event_id, envelope, created_at) VALUES ($1, $2, $3) ON CONFLICT (event_id) DO NOTHING RETURNING id`,
                    [`run:${row.id}:control-request:${target.kind}:${target.subject}:${Math.floor(now() / 1000)}`, JSON.stringify(prepared), now()]);
                return current;
            }
            const next = { ...current, holder: target, since_ms: now(), expires_ms: now() + HOLDER_MS, seq: current.seq + 1 };
            return persistLease(t, fresh, next, 'requested');
        });
    }
    // The owner hands the desk on: they hold a lease a control step gave them (taken back, asked for or granted, so
    // seq > 1), not the first minute Run lends every new session at seq 1 (Actor hands that one to its agent at once),
    // and it has not run out (expireLocked has made it nobody's by then). The history names it owner_release.
    const ownerReleases = (fresh, current) => current.seq > 1 && sameHolder(current.holder, ownerHolder(fresh));
    async function grantControl(row, target, reason = null) {
        if (!target || !['person', 'ai', 'nobody'].includes(target.kind)) throw new SessionError(422, 'run.session.control_target', 'target kind is person, ai or nobody');
        const subject = target.kind === 'nobody' ? null : String(target.subject || '').trim().slice(0, 200);
        if (target.kind !== 'nobody' && !subject) throw new SessionError(422, 'run.session.control_target', 'a person or AI controller needs a subject');
        if (target.kind === 'person' && !require('openvibe-contracts').ids.isSubjectId('user', subject)) throw new SessionError(422, 'run.session.control_target', 'a person controller needs a Network usr_ subject');
        const holder = { kind: target.kind, subject };
        return changeControl(row, async (t, fresh, current) => {
            if (sameHolder(holder, current.holder)) return current;
            const next = { ...current, holder, since_ms: now(), expires_ms: holder.kind === 'nobody' ? null : now() + HOLDER_MS, seq: current.seq + 1 };
            const saved = await persistLease(t, fresh, next, reason || (ownerReleases(fresh, current) ? 'owner_release' : 'granted'));
            if (holder.kind === 'person' && holder.subject !== bare(fresh.owner)) {
                await t.maybe('INSERT INTO run_session_control_guests (session_id, subject, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING session_id', [row.id, holder.subject, now()]);
            }
            return saved;
        });
    }
    async function takeControl(row) { return grantControl(row, ownerHolder(row), 'owner_take_back'); }

    // Serialize the *initiation* of each Bot send with a controller change, including sends after
    // token preparation/retry. Do not hold the row lock awaiting the network or the desk reply.
    function dispatchFence(row, verify) {
        return (send) => db.tx(async (t) => {
            const fresh = await store.lock(t, row.id);
            if (!samePlacement(fresh, row) || fresh.state !== row.state) throw notRunning();
            await verify(t, fresh);
            let response;
            try { response = Promise.resolve(send()); } catch (e) { response = Promise.reject(e); }
            void response.catch(() => {}); // the transport observes it after the transaction releases
            return { response };
        });
    }
    async function verifyController(t, fresh, expected, caller) {
        if (await t.maybe(fillActiveSql, [fresh.id])) throw fillActive();
        // A person other than the owner drives the desk only while their share lasts: a command that passed the route's
        // guest check before the share was deleted (scoped deletion) is not sent.
        if (caller.kind === 'person' && caller.subject !== bare(fresh.owner)
            && !await t.maybe('SELECT 1 FROM run_session_control_guests WHERE session_id = $1 AND subject = $2', [fresh.id, caller.subject])) throw noControl();
        const lease = leaseOf(fresh);
        if (!sameEpoch(lease, expected) || !sameHolder(lease.holder, caller) || expired(lease)) throw noControl();
    }
    const controllerFence = (row, lease, caller) => dispatchFence(row, (t, fresh) => verifyController(t, fresh, lease, caller));
    const startingFence = (row) => dispatchFence(row, (_t, fresh) => {
        if (fresh.updated_at !== row.updated_at) throw notRunning();
    });
    async function fencedDeskCall(name, args, dispatch, options = {}) {
        if (desks.fencesDispatch) return desks[name](...args, { ...options, dispatch });
        // The injected in-process transport has no separate auth phase.
        return (await dispatch(() => desks[name](...args))).response;
    }

    const RESULTS = new Set(['ack', 'nack', 'refused', 'expired']);
    async function act(row, cmd, actor = null) {
        const v = contracts.validate('run.session-control-request@1', cmd);
        if (!v.valid) throw new SessionError(422, 'run.session.invalid', `invalid command: ${(v.errors && v.errors[0] && v.errors[0].message) || 'bad value'}`.slice(0, 300));
        if (cmd.kind === 'browser' && ['active_origin', 'blind_fill'].includes(cmd.value && cmd.value.action)) throw new SessionError(403, 'run.fill.internal_action', 'this browser action is available only through the blind sign-in flow');
        // Saved sign-in profiles (raw cookies/storage) never travel in an ordinary controller reply: export/import/
        // sign-out run only on the internal service path (profileCommand), never via act. Bot carries profile_* for Run
        // on any leased desk, so through this route a guest or an AI holding control would receive the owner's live
        // cookies and site storage, or replace them: every profile_* action is refused, for every caller.
        if (cmd.kind === 'browser' && /^profile_/.test(String(cmd.value && cmd.value.action))) throw new SessionError(403, 'run.fill.internal_action', 'saved sign-ins are handled only through the internal session service');
        if (cmd.kind === 'browser' && Object.hasOwn(cmd.value, 'origins')) throw new SessionError(422, 'run.session.invalid', 'The task origins were fixed when the session was created.');
        if (cmd.kind === 'browser' && row.kind === 'desktop') throw new SessionError(422, 'run.session.kind_mismatch', 'a desktop is used with screen and input: its browser is a window on it');
        const id = cmd.id || `c-${now().toString(36)}`;
        if (row.state !== 'running') throw new SessionError(409, 'run.session.not_running', row.state === 'ended' ? 'the session has ended' : 'the session\'s desk is not running yet');
        const lease = leaseOf(row);
        const caller = actorHolder(actor, row);
        let r;
        try {
            r = await fencedDeskCall('act', [row.machine, row.desk, bare(row.owner), { id, kind: cmd.kind, value: cmd.value }], controllerFence(row, lease, caller), { exactAbsence: true });
        } catch (e) {
            if (e.code === 'run.session.control_held') await logAction(row, id, cmd, caller, 'refused', e.code);
            if (!hostUnreachable(e)) throw e;
            r = false;
        }
        if (r === null || r === false) {
            const ended = await hostLost(row, { unreachable: r === false, expectedLease: lease });
            return { session_id: row.id, id, result: 'refused', code: 'run.session.host_lost', reason: 'the session\'s machine went away', state: ended ? ended.state : 'ended', delivery: 'not_delivered', retry: { safe: true, reason: 'The machine no longer holds this desk' } };
        }
        const at = now();
        await store.noteCommand(db, row.id, lease, at, at + HOLDER_MS);
        const out = { session_id: row.id, id: String(r.id || id).slice(0, 64), result: RESULTS.has(r.result) ? r.result : 'expired', state: 'running' };
        if (r.code != null) out.code = String(r.code).slice(0, 80);
        if (r.reason != null) out.reason = String(r.reason).slice(0, 1000);
        if (r.data && typeof r.data === 'object' && out.result === 'ack') out.data = r.data;
        // An older Bot may omit delivery. Never infer that a timeout or refusal is safe to repeat.
        out.delivery = ['delivered', 'not_delivered', 'uncertain'].includes(r.delivery) ? r.delivery
            : ['ack', 'nack'].includes(out.result) ? 'delivered' : 'uncertain';
        out.retry = { safe: out.delivery === 'not_delivered', reason: out.delivery === 'not_delivered'
            ? 'Bot did not deliver the command' : out.delivery === 'uncertain'
                ? 'The machine may already have run this command' : 'The machine already answered this command' };
        await logAction(row, out.id, cmd, caller, out.result, out.code || null);
        return out;
    }

    async function profileCommand(row, action, value = {}, dispatch = null) {
        const args = [row.machine, row.desk, bare(row.owner), { id: `profile-${require('crypto').randomUUID()}`, kind: 'browser', value: { action, ...value } }];
        const result = dispatch ? await fencedDeskCall('act', args, dispatch) : await desks.act(...args);
        if (!result || result.result !== 'ack') throw new SessionError(502, 'run.profile.unavailable', 'This computer could not save its sign-ins.');
        return result.data;
    }
    // Saves the computer's export into the Actor's saved copy and answers what was kept and what did not fit
    // (profile-categories.js). The earlier copy is never replaced by a missing or malformed export, or when it cannot
    // be read: it may hold what this export leaves out. `drop: false` (the background refresh, a read of the sites, a
    // sign-out) writes nothing rather than give up earlier data for room; only the owner's Save and the end save do,
    // and say so. Nothing saved is never answered as saved: a computer that keeps no sign-ins, or is not running
    // (closed before this save took its turn, or still opening its saved copy), is a 409.
    async function saveProfile(row, locked = false, { drop = true } = {}) {
        if (!row.actor_id) throw new SessionError(409, 'run.profile.none', 'This computer does not keep sign-ins.');
        if (!locked) return profiles.lock(row.owner, row.actor_id, () => saveProfile(row, true, { drop }));
        const fresh = await store.get(db, row.id);
        if (!fresh || fresh.state !== 'running') throw new SessionError(409, 'run.session.not_running', fresh && fresh.state !== 'ended' ? 'The computer is still opening; its sign-ins were not saved.' : 'The computer closed before its sign-ins were saved.');
        const unreadable = () => { throw new SessionError(503, 'run.profile.unavailable', 'The saved sign-ins could not be read, so they were not replaced.'); };
        // Session storage is taken from this export only when this session's restore was given it and confirmed it
        // (a trusted, profile-capable host, restoreProfile / profiles.hold); from any other computer it is not saved
        // and the last good copy stays, as profiles.write's merge keeps it.
        const held = await profiles.readHeld(row.owner, row.actor_id).catch(unreadable);
        const takesSession = Boolean(held && held.session === fresh.id && held.session_storage === true);
        const exported = categories.readExport(await profileCommand(fresh, 'profile_export'), { takesSession });
        if (!exported) throw new SessionError(502, 'run.profile.unavailable', 'This computer did not return its sign-ins in full; the earlier saved copy is kept.');
        const saved = await profiles.read(row.owner, row.actor_id).catch(unreadable);
        const { profile, report } = categories.mergeExport(saved, exported);
        if (!drop && report.dropped.length) throw Object.assign(new SessionError(409, 'run.profile.too_large', 'Saving now would drop earlier saved data; it is saved when the computer closes.'), { wouldDrop: report.dropped });
        await profiles.write(row.owner, row.actor_id, profile, { session: fresh.id });
        return report;
    }
    // Raw session storage goes only to a trusted host that says it can restore it (its private restore): the
    // owner's own machine or an OpenVibe host, never a partner, rented or community one, whichever way the
    // desk was placed (ordinary, pooled or recovered). Anything else gets the cookie/local core alone.
    async function sessionStorageHost(row) {
        if (!PROFILE_SESSION_TRUST.includes(row.trust)) return false;
        let hosts;
        try { hosts = await hostsFor(bare(row.owner), row.kind); } catch { return false; }
        const h = (hosts || []).find((x) => x && x.machine_id === row.machine);
        return Boolean(h && PROFILE_SESSION_TRUST.includes(h.trust) && h.profile_session_storage === true);
    }
    // Restore the saved copy on a starting desk and record what was not confirmed, so the session reports it
    // and its saves keep the last good copy for it (profiles.hold/merge). Returns the notes for the placement.
    // `saved` is the one copy the caller read (and checked against a snapshot's digest): the import sends exactly it.
    async function restoreProfile(row, saved) {
        const capable = await sessionStorageHost(row);
        const data = await profileCommand(row, 'profile_import', { profile: capable ? saved : profiles.core(saved) }, startingFence(row));
        const reply = data && typeof data === 'object' ? data : {};
        const sites = (v) => (Array.isArray(v) ? [...new Set(v.map(profiles.originKey).filter(Boolean))] : []);
        const omitted = sites(reply.omitted_origins), pending = sites(reply.pending_origins).filter((o) => !omitted.includes(o));
        const listed = omitted.length || pending.length;
        const confirmed = reply.done === true && !listed;
        const unconfirmed = !confirmed && !listed;
        // An unconfirmed (older or unsupported) restore holds every saved site; a partial one the sites it named.
        const everySite = [...saved.origins, ...(Array.isArray(saved.session_origins) ? saved.session_origins : [])].map((o) => o && o.origin);
        await profiles.hold(row.owner, row.actor_id, row.id, { session_storage: capable && !unconfirmed, origins: unconfirmed ? everySite : [...omitted, ...pending] });
        const notes = [];
        const n = (k, one) => `${k} saved site${k === 1 ? '' : 's'} ${one}`;
        if (!capable && profiles.carriesSession(saved)) notes.push('Saved session storage was not sent: this computer cannot restore it safely. The saved copy is kept.');
        if (unconfirmed) notes.push('This computer did not confirm restoring the saved sign-ins; the saved copy is kept unchanged.');
        else if (listed) notes.push(`${[omitted.length ? n(omitted.length, 'could not be restored') : null, pending.length ? n(pending.length, 'restore when first opened') : null].filter(Boolean).join('; ')}; their saved copies are kept unchanged.`);
        if (notes.length) log.warn(`[Run] session ${row.id}: saved sign-ins restored only in part (${omitted.length} omitted, ${pending.length} pending${unconfirmed ? ', unconfirmed' : ''}${!capable && profiles.carriesSession(saved) ? ', session storage withheld' : ''})`);
        return notes;
    }
    // `unsaved` in an answer: the open computer's latest changes are not in the saved copy, and why.
    const unsavedOf = (e) => ({ reason: e && e.status && e.code ? e.message : 'The computer’s latest changes could not be saved.', ...(e && e.wouldDrop ? { would_drop: e.wouldDrop } : {}) });
    // Reading the sites never gives up saved data, and always shows what is saved: a save that would not fit, or a
    // computer that does not answer with a usable export, leaves the copy as it is and says so.
    async function profileSites(owner, actorId) {
        const row = await db.maybe("SELECT * FROM run_sessions WHERE owner=$1 AND actor_id=$2 AND state='running'", [owner, actorId]);
        let saved = null, unsaved = null;
        if (row) {
            try { saved = await saveProfile(row, false, { drop: false }); }
            catch (e) {
                // A person whose account was erased meanwhile is refused, as every save of theirs is (profiles.js).
                if (!(e && e.status && e.code) || e.code === 'run.session.account_deleted') throw e;
                if (e.code !== 'run.session.not_running') unsaved = unsavedOf(e); // it closed meanwhile: the copy is what is saved
            }
        }
        const copy = await profiles.read(owner, actorId);
        return { sites: categories.sitesOf(copy), ...categories.notes(saved || categories.retained(copy)), ...(unsaved ? { unsaved } : {}) };
    }
    async function signOut(owner, actorId, site) {
        if (!/^[a-z0-9.-]{1,253}$/.test(site || '')) throw new SessionError(422, 'run.profile.invalid', 'Choose a site.');
        // Lock the session row against lifecycle changes while clearing the live and saved copies.
        return profiles.lock(owner, actorId, async t => {
            const row = await t.maybe("SELECT * FROM run_sessions WHERE owner=$1 AND actor_id=$2 AND state<>'ended' FOR UPDATE", [owner, actorId]);
            if (row && row.state !== 'running') throw new SessionError(409, 'run.profile.busy', 'Wait for the computer to open.');
            let unsaved = null;
            if (row) {
                await profileCommand(row, 'profile_sign_out', { site });
                // The computer has signed out, so the saved copy loses the site whatever the refresh of the rest does.
                // The refresh runs in a savepoint: its failure is reported, never allowed to undo the sign-out.
                try { await t.tx(() => saveProfile(row, true, { drop: false })); }
                catch (e) { unsaved = unsavedOf(e); if (!(e && e.status && e.code)) log.warn(`[Run] session ${row.id}: saved sign-ins were not refreshed after a sign-out`); }
            }
            await profiles.forget(owner, actorId, site);
            const copy = await profiles.read(owner, actorId);
            return { sites: categories.sitesOf(copy), ...categories.notes(categories.retained(copy)), ...(unsaved ? { unsaved } : {}) };
        });
    }

    // Scoped deletion (server/sessions/deletion.js): under the lock a session of this agent takes to save or sign out,
    // its open session stops without saving, then its saved sign-ins go. → { stopped, erased }
    async function dropProfile(owner, actorId) {
        return profiles.lock(owner, actorId, async (t) => {
            const open = await t.maybe("SELECT id FROM run_sessions WHERE owner=$1 AND actor_id=$2 AND state<>'ended'", [owner, actorId]);
            const ended = open ? await finishLocked(await store.get(db, open.id), 'ended', 'deleted by its person', { save: false, retryRelease: true }) : null;
            const gone = await t.many('DELETE FROM run_actor_profiles WHERE owner=$1 AND actor_id=$2 RETURNING sealed', [owner, actorId]);
            return { stopped: ended && ended.state === 'ended' ? 1 : 0, erased: gone.filter((r) => r.sealed).length };
        });
    }

    const EXACT_HTTPS_ORIGIN = /^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/;
    const exactOrigin = (value) => {
        try { if (typeof value !== 'string' || !EXACT_HTTPS_ORIGIN.test(value)) return null; const u = new URL(value); if (u.protocol !== 'https:' || u.origin !== value) return null; return u.origin; }
        catch { return null; }
    };
    async function createFillRequest(row, requestedOrigin, actor) {
        const origin = exactOrigin(requestedOrigin);
        if (!origin) throw new SessionError(422, 'run.fill.origin', 'origin must be an exact HTTPS origin');
        if (row.state !== 'running' || !row.machine || !row.desk) throw new SessionError(409, 'run.session.not_running', 'the session is not running');
        if (row.kind === 'desktop') throw new SessionError(422, 'run.session.kind_mismatch', 'a blind sign-in fills a browser session, not a desktop');
        if (!['user-owned', 'first-party'].includes(row.trust)) throw new SessionError(403, 'run.fill.machine_forbidden', 'blind fill is available only on your machine or OpenVibe machines');
        const expiredFill = await db.maybe("UPDATE run_session_fill_requests SET state = 'expired', decision = 'expired', finished_at = $2 WHERE session_id = $1 AND state = 'pending' AND expires_at <= $2 RETURNING id, agent_subject", [row.id, now()]);
        if (expiredFill) setTimeout(async () => { await resumeFill(expiredFill.id, row.id, expiredFill.agent_subject).catch(() => {}); }, 5000).unref?.();
        const recent = await db.maybe("SELECT decision, COALESCE(finished_at, expires_at) AS ended_at FROM run_session_fill_requests WHERE session_id = $1 ORDER BY created_at DESC LIMIT 1", [row.id]);
        if (recent && ['declined', 'expired'].includes(recent.decision) && now() - Number(recent.ended_at) < 60_000) throw new SessionError(429, 'run.fill.cooldown', 'wait before asking for another sign-in approval');
        if (fills.has(row.id)) throw new SessionError(409, 'run.fill.pending', 'a sign-in approval is already pending');
        const hourly = await db.many("SELECT id FROM run_session_fill_requests WHERE session_id = $1 AND created_at > $2 LIMIT 10", [row.id, now() - 60 * 60 * 1000]);
        if (hourly.length >= 10) throw new SessionError(429, 'run.fill.limit', 'this session reached its sign-in approval limit');
        const lease = leaseOf(row);
        const holder = actorHolder(actor, row);
        if (holder.kind !== 'ai' || !sameHolder(lease.holder, holder)) throw new SessionError(403, 'run.fill.control_required', 'the agent must hold this session control lease');
        const current = await fencedDeskCall('act', [row.machine, row.desk, bare(row.owner), { id: `fill-origin-${now()}`, kind: 'browser', value: { action: 'active_origin' } }], controllerFence(row, lease, holder));
        const activeOrigin = current && current.result === 'ack' && current.data && current.data.origin;
        if (exactOrigin(activeOrigin) !== origin) throw new SessionError(409, 'run.fill.origin_mismatch', 'the active tab origin does not match');
        const id = `fr_${require('openvibe-contracts').ids.ulid()}`;
        const expires = await db.tx(async (t) => {
            const fresh = await store.lock(t, row.id);
            if (!samePlacement(fresh, row) || fresh.state !== 'running') throw notRunning();
            await verifyController(t, fresh, lease, holder);
            const created = now();
            const expiresAt = created + 120_000;
            await t.maybe(`INSERT INTO run_session_fill_requests (id, session_id, machine_node_id, agent_subject, origin, state, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,'pending',$6,$7) RETURNING id`, [id, row.id, row.machine, holder.subject, origin, created, expiresAt]);
            const paused = { ...leaseOf(fresh), holder: { kind: 'nobody', subject: null }, since_ms: created, expires_ms: null, seq: lease.seq + 1 };
            await persistLease(t, fresh, paused, 'awaiting_fill');
            return expiresAt;
        });
        fills.set(row.id, id);
        turnStill(row.id);
        Promise.resolve(notifyFill({ subject: bare(row.owner), id, origin, agent: String(holder.subject).slice(0, 200), computer: String(row.machine).slice(0, 200), expiresAt: new Date(expires).toISOString() }))
            .catch((e) => log.warn(`[Run] fill notification ${id}: ${e.code || e.message}`));
        return { request_id: id, status: 'pending' };
    }
    async function approveFill(id, envelope, owner) {
        const request = await db.maybe("SELECT * FROM run_session_fill_requests WHERE id = $1 AND state = 'pending' AND expires_at > $2", [id, now()]);
        if (!request) throw new SessionError(404, 'run.fill.not_found', 'no pending approval');
        const row = await store.get(db, request.session_id);
        if (!row || row.owner !== owner) throw new SessionError(404, 'run.fill.not_found', 'no pending approval');
        if (typeof envelope !== 'string' || envelope.length < 12 || envelope.length > 16_384 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(envelope)) throw new SessionError(413, 'run.fill.envelope', 'the base64 encrypted envelope must be at most 16 KB');
        const claimed = await db.maybe("UPDATE run_session_fill_requests SET state = 'running', decision = 'approved' WHERE id = $1 AND state = 'pending' AND expires_at > $2 RETURNING id", [id, now()]);
        if (!claimed) throw new SessionError(409, 'run.fill.used', 'the approval was already used');
        const result = await fencedDeskCall('act', [row.machine, row.desk, bare(row.owner), { id: `fill-${id}`, kind: 'browser', value: { action: 'blind_fill', request_id: id, envelope } }],
            dispatchFence(row, async (t, fresh) => {
                const lease = leaseOf(fresh);
                const stillClaimed = await t.maybe("SELECT id FROM run_session_fill_requests WHERE id = $1 AND state = 'running' AND resumed_at IS NULL", [id]);
                if (!stillClaimed || fresh.state !== 'running' || lease.holder.kind !== 'nobody' || lease.since_ms !== Number(request.created_at)) throw noControl();
            })).catch(() => null);
        const outcome = result && result.result === 'ack' && result.data && result.data.outcome === 'ok' ? 'ok' : 'failed';
        await db.maybe("UPDATE run_session_fill_requests SET state = $1, outcome = $1, finished_at = $2 WHERE id = $3 AND state = 'running'", [outcome, now(), id]);
        setTimeout(async () => {
            await resumeFill(id, row.id, request.agent_subject).catch(() => {});
        }, 5000).unref?.();
        return { request_id: id, outcome, reason: outcome === 'ok' ? null : 'decrypt_failed' };
    }
    async function decideFill(id, decision, owner) {
        if (decision !== 'declined') throw new SessionError(422, 'run.fill.decision', 'unsupported decision');
        const row = await db.maybe("UPDATE run_session_fill_requests f SET state = 'failed', decision = 'declined', outcome = 'failed', finished_at = $1 FROM run_sessions s WHERE f.id = $2 AND f.session_id = s.id AND s.owner = $3 AND f.state = 'pending' AND f.expires_at > $1 RETURNING f.session_id, f.agent_subject", [now(), id, owner]);
        if (!row) throw new SessionError(404, 'run.fill.not_found', 'no pending approval');
        setTimeout(async () => { await resumeFill(id, row.session_id, row.agent_subject).catch(() => {}); }, 5000).unref?.();
        return { request_id: id, outcome: 'failed', reason: 'refused' };
    }
    async function resumeFill(id, sessionId, agentSubject) {
        await db.tx(async (t) => {
            const session = await store.lock(t, sessionId);
            const claimed = await t.maybe("UPDATE run_session_fill_requests SET resumed_at = $1 WHERE id = $2 AND session_id = $3 AND resumed_at IS NULL RETURNING created_at", [now(), id, sessionId]);
            if (!claimed || session?.state !== 'running') return;
            const lease = leaseOf(session);
            if (lease.holder.kind !== 'nobody' || lease.since_ms !== Number(claimed.created_at)) return;
            await persistLease(t, session, { ...lease, holder: { kind: 'ai', subject: agentSubject }, since_ms: now(), expires_ms: now() + HOLDER_MS, seq: lease.seq + 1 }, 'fill_finished');
        });
        if (fills.get(sessionId) === id) fills.delete(sessionId);
    }
    async function getFillRequest(id, sessionId, owner) {
        const r = await db.maybe('SELECT f.id, f.origin, f.state, f.outcome, f.created_at, f.expires_at FROM run_session_fill_requests f JOIN run_sessions s ON s.id=f.session_id WHERE f.id=$1 AND f.session_id=$2 AND s.owner=$3', [id, sessionId, owner]);
        if (!r) throw new SessionError(404, 'run.fill.not_found', 'no such fill request');
        const reason = r.state === 'expired' ? 'expired' : r.outcome === 'failed' ? 'refused' : null;
        return { request_id:r.id, origin:r.origin, state:r.state, outcome:r.outcome || null, created_at:new Date(Number(r.created_at)).toISOString(), expires_at:new Date(Number(r.expires_at)).toISOString(), reason };
    }
    async function listFillRequests(owner) {
        const rows = await db.many("SELECT f.id, f.session_id, f.machine_node_id, f.origin, f.created_at, f.expires_at, f.agent_subject FROM run_session_fill_requests f JOIN run_sessions s ON s.id = f.session_id WHERE s.owner = $1 AND f.state = 'pending' AND f.expires_at > $2 ORDER BY f.created_at", [owner, now()]);
        return rows.map((r) => ({ id: r.id, session_id: r.session_id, machine_node_id: r.machine_node_id, origin: r.origin,
            created_at: new Date(Number(r.created_at)).toISOString(), expires_at: new Date(Number(r.expires_at)).toISOString(), agent: String(r.agent_subject).slice(0, 200), computer: String(r.machine_node_id).slice(0, 200) }));
    }

    async function logAction(row, id, cmd, actor, result, code) {
        const kind = String(cmd.kind || 'unknown').slice(0, 40);
        const action = kind === 'browser' && cmd.value && typeof cmd.value.action === 'string' ? cmd.value.action.slice(0, 48) : null;
        // A guest's line is written only while their share lasts: a reply that comes back after their account was
        // erased (or their share withdrawn) names no one who is gone. The share row is locked for the check, so an
        // erasure deleting it either waits for this line (and then deletes it too) or has committed (and no line is written).
        const guest = actor.kind === 'person' && String(actor.subject || '') !== bare(row.owner);
        await db.maybe(`INSERT INTO run_session_actions (session_id, command_id, kind, action, actor_kind, actor_subject, result, code, created_at)
            SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9
            WHERE NOT $10::boolean OR EXISTS (SELECT 1 FROM run_session_control_guests WHERE session_id = $1 AND subject = $6 FOR SHARE)
            RETURNING id`, [row.id, String(id).slice(0, 64), kind, action, actor.kind,
            String(actor.subject || '').slice(0, 200), String(result).slice(0, 24), code ? String(code).slice(0, 80) : null, now(), guest]);
    }
    async function timeline(row, limit = 50, before = null) {
        const n = Math.min(100, Math.max(1, Number(limit) || 50));
        const args = [row.id];
        const cursor = Number(before);
        const where = before && Number.isInteger(cursor) ? ` AND id < $${args.push(cursor)}` : '';
        args.push(n + 1);
        const rows = await db.many(`SELECT id, command_id, kind, action, actor_kind, actor_subject, result, code, created_at
            FROM run_session_actions WHERE session_id = $1${where} ORDER BY id DESC LIMIT $${args.length}`, args);
        const more = rows.length > n;
        const actions = rows.slice(0, n).map((a) => ({ id: Number(a.id), command_id: a.command_id, kind: a.kind, action: a.action,
            actor: { kind: a.actor_kind, subject: a.actor_subject }, result: a.result, code: a.code, at: new Date(Number(a.created_at)).toISOString() }));
        return { actions, next_cursor: more ? String(actions.at(-1).id) : null };
    }
    async function isGuest(row, subject) {
        if (!row || !subject || String(subject) === bare(row.owner)) return false;
        return Boolean(await db.maybe('SELECT 1 FROM run_session_control_guests WHERE session_id = $1 AND subject = $2', [row.id, String(subject)]));
    }
    // ── Snapshots (E2): durable restorable records of a session ──
    // A snapshot is Run's own record (run_session_snapshots): the desk's kind/size/lifetime and, for a kept
    // browser, the moment its sealed sign-ins were last saved. The desk runs on Bot's machine and is never
    // copied; restoring opens a fresh session of the same kind whose start imports that saved profile, as a
    // kept desk already does. Without the durable signing key an Actor's sign-ins cannot be sealed, so an
    // Actor session's snapshot stays honestly unavailable; a plain session's metadata snapshot needs no key.
    const SNAPSHOT_UNAVAILABLE = 'Snapshots are not available on this machine.';
    const presentSnapshot = (r) => r ? {
        id: r.id, session_id: r.session_id, kind: r.kind, template: r.template, actor_id: r.actor_id || null,
        size: { width: Number(r.width), height: Number(r.height) }, ttl_s: Number(r.ttl_s), idle_s: Number(r.idle_s),
        requirements: r.requirements ? (typeof r.requirements === 'string' ? JSON.parse(r.requirements) : r.requirements) : null,
        machine_asked: r.machine_asked || null, compute_pool: r.compute_pool || null,
        captured: { machine: r.machine_id || null, desk: r.desk || null, profile_updated_at: r.profile_updated_at == null ? null : new Date(Number(r.profile_updated_at)).toISOString(), timeline_last_id: r.timeline_last_id == null ? null : Number(r.timeline_last_id) },
        created_at: new Date(Number(r.created_at)).toISOString(),
    } : null;
    async function snapshot(row) {
        if (!row) throw new SessionError(404, 'run.session.not_found', 'no such session');
        if (row.actor_id && !profiles.enabled) return { available: false, message: SNAPSHOT_UNAVAILABLE };
        const rows = await db.many('SELECT * FROM run_session_snapshots WHERE session_id = $1 ORDER BY created_at DESC, id DESC LIMIT 10', [row.id]);
        return { available: true, snapshot: presentSnapshot(rows[0]), snapshots: rows.map(presentSnapshot) };
    }
    const digestProfile = (value) => value == null ? null : crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const profileDigestOf = async (owner, actorId) => {
        if (!actorId || !profiles.enabled) return null;
        try { return digestProfile(await profiles.read(owner, actorId)); }
        catch { return null; }
    };

    async function takeSnapshot(row) {
        if (!row) throw new SessionError(404, 'run.session.not_found', 'no such session');
        if (row.actor_id && !profiles.enabled) throw new SessionError(503, 'run.snapshot.unavailable', SNAPSHOT_UNAVAILABLE);
        const fresh = await store.get(db, row.id);
        // A row an account erasure kept for its money or its desk (erased_at, server/account-data.js) is no longer the
        // person's session: nothing about them is captured from it, as when the erasure removed the row (404).
        if (!fresh || fresh.erased_at != null) throw new SessionError(404, 'run.session.not_found', 'no such session');
        // A computer that closed meanwhile has had its end save; the snapshot is taken from the saved copy.
        if (fresh.actor_id && fresh.state === 'running') {
            try { await saveProfile(fresh); } catch (e) { if (e.code !== 'run.session.not_running') throw e; }
        }
        const prof = fresh.actor_id ? await db.maybe('SELECT updated_at FROM run_actor_profiles WHERE owner = $1 AND actor_id = $2', [fresh.owner, fresh.actor_id]) : null;
        // A snapshot whose sign-ins could not be read can never be verified at restore (every restore would be
        // a 409), so a failed read fails the capture before anything is stored.
        let profileDigest = null;
        if (fresh.actor_id) {
            try { profileDigest = digestProfile(await profiles.read(fresh.owner, fresh.actor_id)); }
            catch { profileDigest = null; }
            if (profileDigest == null) throw new SessionError(503, 'run.snapshot.profile_unreadable', 'The saved sign-ins could not be read, so no snapshot was taken; try again later.');
        }
        const tl = await db.maybe('SELECT MAX(id) AS max FROM run_session_actions WHERE session_id = $1', [fresh.id]);
        const id = `snap_${require('openvibe-contracts').ids.ulid()}`;
        const at = now();
        // The session may have been erased (scoped deletion, account erasure) since it was read above. The insert
        // runs under the erasure mark's shared lock (server/jobs/erased-subjects.js) with the session row held: an
        // account erasure that took the lock first has committed its mark and erased_at, so the capture is a 404;
        // one that waits deletes the person's snapshots again once it holds the lock (server/account-data.js), so
        // what this wrote goes too. A session row deleted meanwhile (scoped deletion) is not found here, and the
        // cascading foreign key (migrations/0049) takes its snapshots with it.
        const made = await db.tx(async (t) => {
            if (await erasedSubjects.erased(t, fresh.owner)) return false;
            const live = await t.maybe('SELECT owner, erased_at FROM run_sessions WHERE id = $1 FOR SHARE', [fresh.id]);
            if (!live || live.owner !== fresh.owner || live.erased_at != null) return false;
            await t.exec(`INSERT INTO run_session_snapshots (id, session_id, owner, kind, template, actor_id, width, height, ttl_s, idle_s, requirements, machine_asked, compute_pool, machine_id, desk, profile_updated_at, timeline_last_id, task_origins, created_at, profile_digest, compute_strategy)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
            [id, fresh.id, fresh.owner, fresh.kind, fresh.template || 'browser', fresh.actor_id || null, Number(fresh.width), Number(fresh.height), Number(fresh.ttl_s), Number(fresh.idle_s),
             fresh.requirements ? JSON.stringify(fresh.requirements) : null, fresh.machine_asked || null, fresh.compute_pool || null, fresh.machine || null, fresh.desk || null,
             prof ? Number(prof.updated_at) : null, tl && tl.max != null ? Number(tl.max) : null,
             fresh.task_origins != null ? JSON.stringify(fresh.task_origins) : null, at, profileDigest, fresh.compute_strategy || null]);
            return true;
        });
        if (!made) throw new SessionError(404, 'run.session.not_found', 'no such session');
        return presentSnapshot(await db.maybe('SELECT * FROM run_session_snapshots WHERE id = $1', [id]));
    }
    async function restoreSnapshot(row, snapshotId, via = null, { approvedHour } = {}) {
        if (!row) throw new SessionError(404, 'run.session.not_found', 'no such session');
        // Only an omitted id means "the latest snapshot"; a supplied one ("", false, 0, null…) must name a
        // snapshot, or a malformed id would silently open a billable desk from a different snapshot.
        if (snapshotId !== undefined && (typeof snapshotId !== 'string' || snapshotId === '')) {
            throw new SessionError(422, 'run.snapshot.id_invalid', 'snapshot_id, when given, is a snapshot id (snap_…); omit it to restore the latest snapshot.');
        }
        const snap = snapshotId !== undefined
            ? await db.maybe('SELECT * FROM run_session_snapshots WHERE id = $1 AND session_id = $2', [String(snapshotId), row.id])
            : await db.maybe('SELECT * FROM run_session_snapshots WHERE session_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1', [row.id]);
        if (!snap) throw new SessionError(404, 'run.snapshot.not_found', 'this session has no snapshot to restore');
        if (snap.actor_id && !profiles.enabled) throw new SessionError(503, 'run.snapshot.unavailable', SNAPSHOT_UNAVAILABLE);
        // The restored desk opens the actor's CURRENT saved sign-ins at start; if they changed since the
        // snapshot, restoring would silently open a different browser than the one captured. Refuse instead.
        if (snap.actor_id && profiles.enabled && snap.profile_digest == null) {
            // Captured before profile digests existed (or the capture could not read the profile): whether
            // the sign-ins are still the captured ones is unverifiable, and reopening blind is how a wrong
            // browser gets restored. Refuse; a fresh snapshot carries a digest.
            throw new SessionError(409, 'run.snapshot.profile_unverifiable', 'This snapshot cannot prove its saved sign-ins are unchanged; take a new snapshot instead of restoring this one.');
        }
        if (snap.actor_id && profiles.enabled && snap.profile_digest != null) {
            const curDigest = await profileDigestOf(snap.owner, snap.actor_id);
            if (curDigest !== snap.profile_digest) throw new SessionError(409, 'run.snapshot.profile_changed', 'Saved sign-ins changed since this snapshot; take a new snapshot instead of restoring this one.');
        }
        const requirements = snap.requirements ? (typeof snap.requirements === 'string' ? JSON.parse(snap.requirements) : snap.requirements) : null;
        const savedOrigins = snap.task_origins == null ? null : (typeof snap.task_origins === 'string' ? JSON.parse(snap.task_origins) : snap.task_origins);
        const body = { kind: snap.kind, width: Number(snap.width), height: Number(snap.height), ttl_s: Number(snap.ttl_s), idle_s: Number(snap.idle_s),
            ...(requirements ? { requirements } : {}), ...(snap.machine_asked ? { machine: snap.machine_asked } : {}) };
        const out = await create(row.owner, via, body, { template: snap.template, ...(snap.actor_id ? { actor: snap.actor_id } : {}), ...(snap.compute_pool ? { pool: snap.compute_pool } : {}),
            ...(snap.compute_strategy ? { strategy: snap.compute_strategy } : {}), approvedHour,
            ...(savedOrigins != null ? { origins: savedOrigins } : {}),
            ...(snap.actor_id ? { restoreProfileDigest: snap.profile_digest } : {}) });
        return { ...out, snapshot: presentSnapshot(snap) };
    }

    /**
     * The session's newest frame, as a small JPEG (plan 2026-11-07: the live still Surf's card shows and the Dock
     * links to). It reuses the desk's own capture — the `screen` command on the session's lease, the same one Actor's
     * computer tools read — at most STILL_WIDTH wide, and at most once a second: a caller asking again inside the
     * second gets the frame already captured.
     *
     * Curtain now: while the session's curtain is up the answer is the curtain picture, never a call to the desk.
     * A session that is not running has no frame (404): the caller never learns whether a machine is there.
     * The desk's `frame` (seq, changed, blank) comes back as it said it, checked by frameOf; the curtain has none.
     * The desk may answer late: a capture begun before a curtain, a sign-in fill or Stop (here or in another Run
     * process, read again from the database) is never shown or kept.
     * → { bytes, type, width, height, curtain, frame } or throws SessionError.
     */
    async function withheld(row) {
        if (!row) throw new SessionError(404, 'run.session.not_found', 'no such session');
        const protectedFill = fills.has(row.id) || await db.maybe(fillActiveSql, [row.id]);
        if (protectedFill) throw new SessionError(423, 'run.fill.in_progress', 'capture withheld while a sign-in fill is active');
        if (row.state !== 'running' || !row.machine || !row.desk) throw new SessionError(404, 'run.session.no_still', 'this session has no picture');
        if (row.curtain) return { bytes: curtain.BYTES, type: curtain.TYPE, width: curtain.WIDTH, height: curtain.HEIGHT, curtain: true, frame: null };
        return null;
    }
    async function still(row) {
        const shut = await withheld(row);
        if (shut) return shut;
        const fresh = stills.get(row.id);
        if (fresh && now() - fresh.at < STILL_MIN_MS) return fresh;
        if (pending.has(row.id)) return pending.get(row.id);
        const turn = stillTurn.get(row.id) || 0;
        const shot = (async () => {
            const r = await desks.act(row.machine, row.desk, bare(row.owner), { id: `still-${Math.floor(now() / 1000)}`, kind: 'screen', value: { max_width: STILL_WIDTH } }, { exactAbsence: true })
                .catch((e) => { if (hostUnreachable(e)) return false; throw e; });
            if (r === null || r === false) {
                await hostLost(row, { unreachable: r === false });
                throw new SessionError(404, 'run.session.no_still', 'this session has no picture');
            }
            const d = r && r.result === 'ack' && r.data ? r.data : null;
            if (!d || !d.content_b64 || !/^(jpeg|png)$/.test(String(d.format || ''))) {
                // 12-13: say why, in the machine's own words, and log it once a session and code. Computer's live screen
                // showed nothing on ov-node-01 for a whole minute and every still said only "not sent a frame yet".
                const why = r && r.result !== 'ack' ? [r.code, r.reason].filter(Boolean).map(String).join(': ').slice(0, 300)
                    : d ? `an answer with no picture (format ${String(d.format || 'none').slice(0, 20)})` : '';
                const key = `${row.id} ${(r && (r.code || r.result)) || 'empty'}`;
                if (why && !stillWarned.has(key)) {
                    stillWarned.add(key);
                    if (stillWarned.size > 1000) stillWarned.clear();
                    log.warn(`[Run] session ${row.id}: no still from ${row.machine}: ${why}`);
                }
                throw new SessionError(404, 'run.session.no_still', why ? `the desk sent no picture: ${why}` : 'the desk has not sent a frame yet');
            }
            const bytes = Buffer.from(String(d.content_b64), 'base64');
            if (!bytes.length) throw new SessionError(404, 'run.session.no_still', 'the desk sent no picture');
            // Ask again now the desk has answered: the curtain, a fill or Stop may have come while it took the picture.
            const after = await store.get(db, row.id);
            if (!after || !samePlacement(after, row)) throw new SessionError(404, 'run.session.no_still', 'this session has no picture');
            const shutNow = await withheld(after);
            if (shutNow) return shutNow;
            if ((stillTurn.get(row.id) || 0) !== turn) throw new SessionError(404, 'run.session.no_still', 'the curtain moved while the desk took its picture; ask again');
            const out = { at: now(), bytes, type: d.format === 'png' ? 'image/png' : 'image/jpeg', width: Number(d.width) || null, height: Number(d.height) || null, curtain: false, frame: frameOf(d.frame) };
            stills.set(row.id, out);
            if (stills.size > 500) stills.delete(stills.keys().next().value);
            return out;
        })().finally(() => pending.delete(row.id));
        pending.set(row.id, shot);
        return shot;
    }

    /** Curtain now: raise or lift the session's privacy screen. The next still is the curtain picture, never the desk. */
    async function setCurtain(row, up) {
        if (!row || row.state === 'ended') throw new SessionError(409, 'run.session.not_running', 'the session has ended');
        const saved = await store.update(db, row.id, { curtain: Boolean(up), updated_at: now() });
        turnStill(row.id);
        return saved;
    }

    // ── placement ─────────────────────────────────────────────────────────────────────────────────────────────
    async function hostsFor(subject, kind = 'browser') {
        const key = `${kind}:${subject}`;
        const c = hostCache.get(key);
        if (c && now() - c.at < HOST_CACHE_MS) return c.hosts;
        const hosts = await desks.hosts(subject, kind);
        hostCache.set(key, { at: now(), hosts });
        if (hostCache.size > 500) hostCache.clear();
        return hosts;
    }
    /** Both of Bot's lists for the person, within MACHINE_CHECK_MS. → hosts, or null when Bot did not answer in time */
    async function ownLists(subject, kind) {
        let timer;
        const late = new Promise((resolve) => { timer = setTimeout(resolve, cfg.machineCheckMs || MACHINE_CHECK_MS, null); });
        if (timer.unref) timer.unref();
        const lists = Promise.all([hostsFor(subject, kind), hostsFor(subject, otherKind(kind))]).then((both) => [].concat(...both.map((l) => l || [])));
        try { return await Promise.race([lists.catch(() => null), late]); }
        finally { clearTimeout(timer); }
    }
    const forgetHosts = (subject) => { hostCache.delete(`browser:${subject}`); hostCache.delete(`desktop:${subject}`); };
    function candidates(row, hosts, community = false) {
        const live = hosts.filter((h) => h && h.online && Number(h.free) > 0 && typeof h.machine_id === 'string');
        if (row.task_origins !== null) {
            if (row.requirements && Array.isArray(row.requirements.trust) && !row.requirements.trust.includes('user-owned')) return [];
            return live.filter((h) => h.trust === 'user-owned' && !h.shared && (!row.machine_asked || h.machine_id === row.machine_asked))
                .sort((a, b) => Number(b.free) - Number(a.free));
        }
        if (row.machine_asked) return live.filter((h) => h.machine_id === row.machine_asked && h.trust === 'user-owned');
        const named = row.requirements && Array.isArray(row.requirements.trust) ? row.requirements.trust : [...DEFAULT_TRUST, 'community'];
        const allowed = community ? named : named.filter((t) => t !== 'community');
        return live.filter((h) => allowed.includes(h.trust))
            .sort((a, b) => (TRUST_ORDER.indexOf(a.trust) - TRUST_ORDER.indexOf(b.trust)) || (Number(b.free) - Number(a.free)));
    }
    // A desk on someone else's machine runs only where Bot says that machine sandboxes every desk (Link
    // desk_isolation sandbox, Bot's shared). A host that does not say so is never used and never stood in for:
    // the session waits for a sandboxed one or ends unplaceable. Logged once per host, so an operator sees it.
    const unsandboxed = new Set();
    function isolated(row, h) {
        if (!h || h.trust === 'user-owned' || h.shared === true) return true;
        const key = `${h.machine_id}:${h.trust}`;
        if (!unsandboxed.has(key) && unsandboxed.size < 1000) {
            unsandboxed.add(key);
            log.warn(`[Run] session ${row.id}: desk host ${String(h.machine_id).slice(0, 40)} (${String(h.trust).slice(0, 20)}) does not sandbox its desks; skipped`);
        }
        return false;
    }
    const reasonsOf = (row, h) => [
        row.machine_asked ? 'your own machine, as asked' : h.trust === 'user-owned' ? 'your own machine, with room'
            : h.trust === 'first-party' ? 'an OpenVibe desk host with room' : 'a community desk host with room',
        row.kind === 'desktop' ? `${Number(h.free)} desktop${Number(h.free) === 1 ? '' : 's'} free there` : `${Number(h.free)} of ${Number(h.max_browser_desks) || Number(h.free)} desks free there`,
        ...(h.shared ? ['each desk there runs in its own sandbox'] : []),
    ];

    // ── what a start would find (GET /api/v1/me/desk-hosts) ──────────────────────────────────────────────────
    // The hosts a new session of `kind` from this person would go to now, by place()'s own rules: Bot's list for them,
    // online, sandboxed unless their own, not held by an unsettled rental, community only for a person who chose it, an
    // own machine only under a name none of their others shares (both of Bot's lists read, or no answer), and a
    // machine that charges unless a start there surely waits (billing quote: Billing on but not set up; frozen, it is
    // listed not open, as a person whose own price is 0 still starts with no hold; a free one needs no hold). Its price is today's public one, the most the person can pay (never exact above 0: their own is
    // read only by a start, as its first read stores their price-lock day); one not read is listed unpriced, not open.
    // Reads only: no lease, no hold, no row, and nothing written at Billing. Nothing names another person's machine
    // (no id, no address, no owner, nothing about its other users): only the person's own machines carry their id and
    // their own name.
    // Both of Bot's lists are read strictly and not from the placement cache: a 404, a reply without a host list or an
    // entry Run cannot read is a failed read (502), never "no machines", which would offer an own machine whose twin
    // name was never checked (a start then refuses it) or hide them all.
    const CLASS = { 'user-owned': 'own', 'first-party': 'official', community: 'shared' };
    const RANK = { own: 0, official: 1, shared: 2 };
    const NAMES = { official: 'OpenVibe machine', shared: 'Community computer' };
    // Bot counts every desk call of Run (lists, leases, lease checks, for everyone) against one limit for svc:run, so a
    // look costs Bot what placement's own lists do: each of a person's lists is read once per HOST_CACHE_MS, and looks
    // at the same time share that one read. Only a list read in full is kept; a failed read is asked again next time.
    const strictLists = new Map();   // `${kind}:${subject}` → { at, pending, hosts: Promise }
    function strictHosts(subject, kind) {
        const key = `${kind}:${subject}`;
        const c = strictLists.get(key);
        if (c && (c.pending || now() - c.at < HOST_CACHE_MS)) return c.hosts;
        const entry = { at: now(), pending: true, hosts: null };
        entry.hosts = desks.hosts(subject, kind, { strict: true }).then(
            (list) => { entry.pending = false; entry.at = now(); return list; },
            (e) => { if (strictLists.get(key) === entry) strictLists.delete(key); throw e; });
        strictLists.delete(key);
        strictLists.set(key, entry);
        if (strictLists.size > 500) strictLists.delete(strictLists.keys().next().value);
        return entry.hosts;
    }
    const contributorAllows = require('../dispatch/placement').createContributorCheck({ config, db, now, placementChoices });
    async function deskHosts(owner, kind = 'browser') {
        const subject = bare(owner);
        const read = (k) => strictHosts(subject, k);
        const listed = await read(kind);
        let hosts = listed.filter((h) => h && h.online === true && typeof h.machine_id === 'string' && CLASS[h.trust]
            && (h.trust === 'user-owned' || h.shared === true) && (!Array.isArray(h.kinds) || h.kinds.includes(kind)));
        if (hosts.some((h) => h.trust === 'user-owned')) {
            // The other kind's list is needed to know a name is not shared: one Bot did not give is no answer, never an
            // empty list (placement would wait, then refuse the duplicate), so the read fails as Bot's own does.
            const all = [].concat(listed, await read(otherKind(kind)));
            hosts = hosts.filter((h) => h.trust !== 'user-owned' || !sharedName(all, h.machine_id));
        }
        if (broker) hosts = await broker.available(hosts);
        if (!await placementChoices.allowsCommunity(subject)) hosts = hosts.filter((h) => h.trust !== 'community');
        const free = { hour_nano: '0', exact: true, open: true, hide: false, detail: null };
        const pay = kind === 'desktop' && typeof money.quote === 'function' ? await money.quote() : free;
        const { usd } = require('./billing');
        const out = [];
        // Only the raw directory is cached. A contributor can turn an offer off between two reads.
        const memo = new Map();
        for (const h of hosts) {
            if (h.trust === 'community' && !await contributorAllows({ trust: h.trust, node_id: h.machine_id }, { class: kind }, memo)) continue;
            const charged = money.charged({ kind }, h);
            // A priced start surely waits only while Billing is not set up; a free one (hour 0) takes no hold.
            if (charged && pay.hour_nano !== '0' && pay.hide) continue;
            const hour = charged ? pay.hour_nano : '0';
            const cls = CLASS[h.trust];
            const name = cls === 'own' && typeof h.name === 'string' ? shownName(h.name) : '';
            out.push({ name: name || NAMES[cls] || 'Your computer', class: cls, ...(cls === 'own' ? { machine: h.machine_id } : {}),
                free: Number(h.free) > 0, hour_nano: hour, exact: charged ? pay.exact : true,
                price: hour == null ? 'price not known just now' : hour === '0' ? 'free' : `up to ${usd(BigInt(hour))} an hour` });
        }
        out.sort((a, b) => (RANK[a.class] - RANK[b.class]) || (Number(b.free) - Number(a.free)));
        return { kind, hosts: out, payments: { open: pay.open, detail: pay.detail } };
    }

    // Both a lease reply and recovery of a stale start must still own the exact placement.
    // Never send a start event for an ended session or hold a transaction open across Bot calls.
    async function startLeasedDesk(row, recovering = false) {
        let notes = [];
        if (row.actor_id) {
            const current = await store.get(db, row.id);
            if (!current || current.state === 'ended') { await releaseDesk(row); return current; }
            if (current.state !== 'starting' || current.machine !== row.machine || current.desk !== row.desk) return current;
            try {
                const profile = await profiles.read(current.owner, current.actor_id);
                // The queued restore and its recovery must import exactly the profile they check.
                // Keep one read so a later read cannot choose a different profile.
                if (current.restore_profile_digest != null && digestProfile(profile) !== current.restore_profile_digest) {
                    return finish(current, 'unplaceable', 'Saved sign-ins changed since this snapshot; take a new snapshot instead of restoring this one.', { expectedPlacement: current });
                }
                notes = await restoreProfile(current, profile);
            } catch (e) {
                if (e.code === 'run.session.not_running') {
                    const fresh = await store.get(db, row.id);
                    if (!fresh || fresh.state === 'ended') await releaseDesk(row);
                    return fresh;
                }
                if (recovering) throw e;
                return finish(row, 'unplaceable', 'Saved sign-ins could not be opened on this computer.', { expectedPlacement: row });
            }
        }
        const started = await db.tx(async (t) => {
            const saved = await store.update(t, row.id, { state: 'running', started_at: row.started_at || now(), last_used_at: now(), lease_checked_at: now(), updated_at: now(),
                ...(row.restore_profile_digest != null ? { restore_profile_digest: null } : {}),
                ...(notes.length ? { reasons: [...notes, ...(Array.isArray(row.reasons) ? row.reasons : []).filter((r) => !notes.includes(r))].slice(0, 7) } : {}) }, row);
            if (saved) await emit(t, saved, 'run.session.started');
            return saved;
        });
        if (started) return started;
        const current = await store.get(db, row.id);
        if (!current || current.state === 'ended') await releaseDesk(row);
        return current;
    }

    async function place(row) {
        if (now() - row.created_at >= row.ttl_s * 1000) return finish(row, 'unplaceable', 'no machine had room before the session\'s time ran out', { release: false });
        let hosts;
        try { hosts = await hostsFor(bare(row.owner), row.kind); } catch (e) { if (!e.retryable) log.warn(`[Run] session ${row.id}: desk hosts: ${e.code}`); return row; }
        if (row.machine_asked) {
            let others;
            try { others = await hostsFor(bare(row.owner), otherKind(row.kind)); } catch (e) { if (!e.retryable) log.warn(`[Run] session ${row.id}: desk hosts: ${e.code}`); return row; }
            const ambiguous = sharedName([].concat(hosts || [], others || []), row.machine_asked);
            if (ambiguous) return finish(row, 'unplaceable', AMBIGUOUS(ambiguous), { release: false });
        }
        hosts = hosts.filter((h) => isolated(row, h));
        if (broker) hosts = await broker.available(hosts);
        const community = await placementChoices.allowsCommunity(bare(row.owner));
        let list = candidates(row, hosts, community);
        let decision = null;
        if (row.compute_pool && broker) {
            // A pool keeps to the person's choice too: a community machine only for a person who chose them, and a
            // session with an origin list only on the person's own unshared desk, the one that can hold the list.
            decision = await broker.decide(row, row.task_origins !== null ? candidates(row, hosts)
                : community ? hosts : hosts.filter((h) => h && h.trust !== 'community'));
            list = decision.selected ? hosts.filter(h => h.machine_id === decision.selected) : [];
        }
        if (!list.length) {
            if (row.machine_asked && !hosts.some((h) => h.machine_id === row.machine_asked)) return finish(row, 'unplaceable', `that machine is not open to your agent (or it runs no ${row.kind === 'desktop' ? 'desktops' : 'browser desks'})`, { release: false });
            return row;
        }
        const desk = store.deskOf(row.id);
        let unapproved = 0;
        for (const h of list) {
            // A desktop on OpenVibe's machines is held at the person's own approved price before its desk is leased;
            // one whose price they did not approve never goes there.
            if (money.charged(row, h)) {
                const paid = await money.hold(row);
                if (paid.end) return finish(row, 'failed', paid.end, { release: false });
                if (paid.skip) { unapproved++; continue; }
                if (!paid.ok) return store.get(db, row.id);
            }
            const starting = await store.update(db, row.id, { state: 'starting', machine: h.machine_id, desk, trust: h.trust, offer_id: h.shared ? `desk:${h.machine_id}` : null, reasons: [...reasonsOf(row, h), ...(decision ? [...decision.reasons, `estimated ${decision.hourly} ${decision.currency}/hour`] : [])], compute_decision: decision, updated_at: now() }, row);
            if (!starting) return store.get(db, row.id);
            let lease;
            try {
                lease = await fencedDeskCall('lease', [h.machine_id, bare(row.owner), { session: row.id, desk, kind: row.kind === 'desktop' ? 'desktop' : 'browser', width: row.width, height: row.height,
                    ...(row.task_origins !== null ? { origins: row.task_origins } : {}) }], startingFence(starting));
            } catch (e) {
                if (e.code === 'run.session.not_running') return store.get(db, row.id);
                if (e.uncertain || e.code === 'run.session.bot_unavailable') {
                    // The POST may have won even if its reply got lost. Do not erase the tuple
                    // or try a different host. The stale-start pass reads this same desk first.
                    await store.update(db, row.id, { updated_at: now() }, starting);
                    return store.get(db, row.id);
                }
                await store.update(db, row.id, { state: 'placing', machine: null, desk: null, trust: null, offer_id: null, reasons: [], updated_at: now() }, starting);
                forgetHosts(bare(row.owner));
                if (e.code === 'bot.machine_busy' || e.code === 'bot.kind_unavailable' || e.code === 'bot.desk_busy' || e.retryable) continue;
                if (e.code === 'bot.desk_failed') continue;
                log.warn(`[Run] session ${row.id}: lease on ${h.machine_id} refused: ${e.code}`);
                continue;
            }
            if (!lease) { await store.update(db, row.id, { state: 'placing', machine: null, desk: null, trust: null, offer_id: null, reasons: [], updated_at: now() }, starting); continue; }
            return startLeasedDesk(starting);
        }
        if (unapproved && unapproved === list.length) return finish(row, 'failed', 'A desktop on OpenVibe\'s machines is paid by the minute: approve its price to start one. Nothing was held or charged.', { release: false });
        return store.get(db, row.id);
    }

    // ── the tick ──────────────────────────────────────────────────────────────────────────────────────────────
    async function maintain(rows, fn) {
        for (let i = 0; i < rows.length; i += DUE_CONCURRENCY) {
            await Promise.all(rows.slice(i, i + DUE_CONCURRENCY).map(async ({ id }) => {
                try {
                    const row = await store.get(db, id);
                    if (row && row.state === 'running') await fn(row);
                } catch (e) { log.warn(`[Run] session ${id}: ${e.code || e.message}`); }
            }));
        }
        return rows.length;
    }

    function tickDue() {
        const at = now();
        const warn = (lane) => (e) => { log.warn(`[Run] session ${lane}: ${e.code || e.message}`); return 0; };
        // Separate single flights: an outstanding release cannot block lease renewals,
        // and neither waits behind a slow placement call in the creation-order pager.
        if (!expiring) expiring = dueExpiry(db, at, DUE_PER_LANE).then(rows => maintain(rows, async (row) => {
            const nowAt = now();
            if (ttlDeadline(row) <= nowAt) await finish(row, 'ttl', `its ${row.ttl_s} s ran out`);
            else if (idleDeadline(row) <= nowAt) await finish(row, 'idle', `no command for ${row.idle_s} s`);
        })).catch(warn('expiry')).finally(() => { expiring = null; });
        if (!renewing) renewing = dueLease(db, at, at - leaseCheckMs, DUE_PER_LANE).then(rows => maintain(rows, async (row) => {
            const nowAt = now();
            if (deskDeadline(row) <= nowAt || nowAt - (row.lease_checked_at || 0) < leaseCheckMs) return;
            const lease = await desks.get(row.machine, row.desk, bare(row.owner), { exactAbsence: true }).catch((e) => (hostUnreachable(e) ? false : undefined));
            if (lease === null || lease === false) { await hostLost(row, { unreachable: lease === false }); return; }
            // Count failed checks as attempts too: a failing host must not keep
            // occupying the head of the renewal lane while healthy desks wait.
            const stillRunning = await noteLeaseCheck(db, row.id, now());
            if (stillRunning && lease && row.actor_id) await saveProfile(row, false, { drop: false }).catch((e) => { if (e.code !== 'run.session.not_running') log.warn('[Run] saved sign-ins could not be refreshed'); });
        })).catch(warn('renewal')).finally(() => { renewing = null; });
        return Promise.all([expiring, renewing]).then(([a, b]) => a + b);
    }

    async function tickOnce(budget) {
        const expiredFills = await db.many("SELECT id, session_id, agent_subject FROM run_session_fill_requests WHERE state = 'pending' AND expires_at <= $1", [now()]);
        for (const fill of expiredFills) {
            await db.maybe("UPDATE run_session_fill_requests SET state = 'expired', decision = 'expired', finished_at = $1 WHERE id = $2 AND state = 'pending'", [now(), fill.id]);
        }
        const dueResume = await db.many("SELECT id, session_id, agent_subject FROM run_session_fill_requests WHERE state IN ('ok','failed','expired') AND resumed_at IS NULL AND COALESCE(finished_at,expires_at) <= $1", [now() - 5000]);
        for (const fill of dueResume) await resumeFill(fill.id, fill.session_id, fill.agent_subject);
        // Work one bounded page at a time. Freeze the cutoff for the sweep so new arrivals
        // cannot keep pushing its end back. One lookahead row avoids empty ticks on exact pages.
        const through = sweep?.through ?? now();
        const page = await store.open(db, budget + 1, { through, after: sweep });
        if (page.length > budget) {
            page.pop();
            const last = page.at(-1);
            sweep = { through, created_at: last.created_at, id: last.id };
        } else sweep = null;
        for (const row of page) {
            try {
                if (row.state === 'placing') { await place(row); continue; }
                if (row.state === 'starting') {
                    if (now() - row.updated_at < STARTING_STALE_MS) continue;
                    if (now() - row.created_at >= row.ttl_s * 1000) {
                        await finish(row, 'unplaceable', 'no machine confirmed this desk before its time ran out');
                        continue;
                    }
                    const lease = row.machine && row.desk ? await desks.get(row.machine, row.desk, bare(row.owner), { exactAbsence: true }).catch(() => undefined) : null;
                    if (lease === undefined || (lease && lease.session !== row.id)) continue;
                    if (lease) await startLeasedDesk(row, true);
                    else await store.update(db, row.id, { state: 'placing', machine: null, desk: null, trust: null, offer_id: null, reasons: [], updated_at: now() }, row);
                    continue;
                }
                // Running desks are reaped and renewed by the deadline lanes, not this sweep.
                if (deskDeadline(row) <= now()) continue;
                await controlLease(row);
                await db.tx(async (t) => {
                    // Match finishLocked: lock the session before queuing its usage keys.
                    const fresh = await store.lock(t, row.id);
                    if (!fresh || fresh.state !== 'running' || deskDeadline(fresh) <= now()) return;
                    const metered = await meter(t, fresh);
                    if (metered !== fresh.metered_minutes) await store.update(t, row.id, { metered_minutes: metered });
                });
            } catch (e) {
                log.warn(`[Run] session ${row.id}: ${e.code || e.message}`);
            }
        }
        // Bounded, non-blocking cleanup of stopped allocations; a failed lookup/release retains
        // the tuple and next check even across a Run restart. Do not delay other session work.
        // At most DESK_CLEANUP_TRIES tries, counted when taken, so a restart mid-try cannot make the count endless.
        if (desks.enabled) for (const row of await store.dueDeskCleanup(db, now())) {
            const tries = (Number(row.desk_cleanup_attempts) || 0) + 1;
            const gaveUp = () => log.warn(`[Run] session ${row.id}: desk ${row.desk} on ${String(row.machine).slice(0, 40)} did not close after ${DESK_CLEANUP_TRIES} tries; an operator has to close it`);
            if (tries > DESK_CLEANUP_TRIES) { if (await store.endDeskCleanup(db, row.id, row.desk_cleanup_after, now())) gaveUp(); continue; }
            const retry = now() + cleanupWait(tries);
            if (!await store.claimDeskCleanup(db, row.id, row.desk_cleanup_after, retry)) continue;
            const attempt = (async () => {
                try { await desks.end(row.machine, row.desk, bare(row.owner), { expectedSession: row.id, exactAbsence: true }); }
                catch (e) {
                    // Another session's lease on that desk: Bot no longer holds this one's (as releaseDesk), so it is closed.
                    if (e.code === 'run.session.other_lease') { await store.endDeskCleanup(db, row.id, retry, null); return; }
                    if (tries < DESK_CLEANUP_TRIES) { log.warn(`[Run] session ${row.id}: desk cleanup will retry (${e.code || e.message})`); return; }
                    if (await store.endDeskCleanup(db, row.id, retry, now())) gaveUp();
                    return;
                }
                await store.endDeskCleanup(db, row.id, retry, null);
            })().catch((e) => log.warn(`[Run] session ${row.id}: desk cleanup will retry (${e.code || e.message})`))
                .finally(() => { cleaning.delete(attempt); });
            cleaning.add(attempt);
        }
    }
    /** The cleanup tries the lane has started and not finished, each through its own last write: stop() lets them
     *  end before the pool closes, and a caller that must see their result (a test on a real database) awaits them. */
    const cleaning = new Set();
    const deskCleanups = () => Promise.allSettled([...cleaning]).then(() => undefined);
    /** Desktop money in its own single flight (server/sessions/billing.js): holds kept alive and settles retried in
     *  their own turn, never behind placement or the sweep's page, and never holding them up. */
    function tickMoney() {
        if (!charging) charging = money.keepDue((row, reason) => finish(row, 'failed', reason))
            .then(() => money.settleDue())
            .catch((e) => log.warn(`[Run] desktop billing: ${e.code || e.message}`))
            .finally(() => { charging = null; });
        return charging;
    }
    /** One pass at a time. A pass asked for while one runs gets one more pass after it: the running pass may have
     *  listed the open sessions before the caller's change (a session created a moment ago would wait a whole interval,
     *  and a test that ticks right after creating one would see it unplaced). Every caller during a pass shares that
     *  one follow-up. */
    function tick() {
        if (stopping) return Promise.resolve();
        const due = tickDue();
        const paid = tickMoney();
        if (!running) {
            running = due.then(count => tickOnce(SESSIONS_PER_TICK - count)).finally(() => { running = null; });
            return Promise.all([running, paid]).then(() => undefined);
        }
        if (!again) again = running.catch(() => {}).then(() => { again = null; return tick(); });
        return Promise.all([again, paid]).then(() => undefined);
    }

    const OUTPUT_STREAMS = new Set(['stdout', 'stderr', 'system']);
    const OUTPUT_CAP_BYTES = Math.max(1024, Number(cfg.outputCapBytes) || 1048576);
    const OUTPUT_CHUNK_MAX_BYTES = 262144;

    /** Append producer output to the session's ring (item 125). Offsets are monotonic per session. */
    async function appendOutput(id, stream, data) {
        if (!OUTPUT_STREAMS.has(stream)) throw new SessionError(422, 'run.session.output_stream', 'stream must be one of stdout|stderr|system');
        const text = String(data == null ? '' : data);
        if (!text) return null;
        if (Buffer.byteLength(text, 'utf8') > OUTPUT_CHUNK_MAX_BYTES) throw new SessionError(422, 'run.session.output_too_large', `one chunk is at most ${OUTPUT_CHUNK_MAX_BYTES} bytes`);
        // The store checks the session under its lock: an ended session (a deleted one is ended first) takes no output.
        const out = await store.appendOutput(db, id, stream, text, { capBytes: OUTPUT_CAP_BYTES, now });
        if (out && out.refused === 'not_found') throw new SessionError(404, 'run.session.not_found', 'no such session');
        if (out && out.refused === 'ended') throw new SessionError(409, 'run.session.output_ended', 'the session has ended; it takes no more output');
        return out;
    }

    /** Read from a byte offset: exactly the bytes after it, or `truncated` when retention already evicted them. */
    async function readOutput(id, opts = {}) {
        const row = await store.get(db, id);
        if (!row) throw new SessionError(404, 'run.session.not_found', 'no such session');
        return await store.readOutput(db, id, opts);
    }

    return {
        create, act, finish, deskHosts, dropProfile, profileSites, signOut, saveProfile, still, setCurtain, requestControl, grantControl, takeControl, controlLease, timeline, isGuest, snapshot, takeSnapshot, restoreSnapshot, tick, deskCleanups, SessionError,
        appendOutput, readOutput,
        createFillRequest, approveFill, decideFill, listFillRequests, getFillRequest,
        get: (id) => store.get(db, id),
        list: (owner, opts) => store.listOf(db, owner, opts),
        present: (row) => store.present(row, now()),
        start() {
            if (timer || !desks.enabled) return;
            stopping = false;
            timer = setInterval(() => { tick().catch((e) => log.warn(`[Run] session tick: ${e.message}`)); }, tickMs);
            if (timer.unref) timer.unref();
        },
        async stop() {
            stopping = true;
            if (timer) clearInterval(timer);
            timer = null;
            await Promise.allSettled([running, again, expiring, renewing, charging]);
            await deskCleanups();
        },
        status: () => ({ enabled: desks.enabled, note: desks.note, tick_ms: tickMs, max_open: maxOpen, desktop_billing: { enabled: money.enabled, note: money.note } }),
    };
}

module.exports = { createSessions, SessionError, frameOf, endOpenOf, handBackOf, meterSession, OPERATION, OPERATION_DESKTOP, SOURCE };
