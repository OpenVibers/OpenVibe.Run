'use strict';
/**
 * Scoped deletion (plan new 53; Agent Systems Plan II.21 "Deletion"): the person chooses what goes, Run takes away
 * access before it erases anything, and answers a completion record of what it revoked, erased and still holds.
 *
 *   view       { session_id, subject }  one person's share of one session: the grant goes, and the controls come back
 *                                       to the owner if that person held them
 *   session    { session_id }           one session: its shares go, its desk stops, then its timeline, fill requests
 *                                       and the session itself are erased
 *   task       { task_id }              every session of one task, each as `session`
 *   workspace  { actor_id }             one agent's saved sign-ins: its open session stops without saving, then the
 *                                       sealed copy is erased (its past sessions stay)
 *   agent      { actor_id }             the agent identity: its saved sign-ins as `workspace`, and every session it ran
 *   all        {}                       everything Run keeps about the person: every open session stops without saving,
 *                                       then the same erase as account deletion (server/account-data.js)
 *
 * A session whose desk Bot may still be finishing (desk_cleanup_after) keeps its row until that cleanup has run: the
 * record names it under `held` (reason `desk_cleanup`) and says `complete: false`, and the same request later finishes
 * it. For `all`, a session opened after the deletion stopped the others is held the same way (reason `open`). A desktop
 * whose money Billing has not settled yet (billing_state quoted or held, server/sessions/billing.js) keeps its row too
 * (reason `billing`): settleDue retries the settle or release from that row, and erasing it would leave the minutes
 * used uncharged and the person's hold never given back. Desk time already queued for Billing stays, as with account
 * deletion: it is the money record.
 *
 * Each request that passes the checks keeps a record in run_deletions before it starts, so a person who closed the
 * page can list it later (`list`): `running` until it ends, then `done` with its counts, or `failed`. The stored
 * record has no target ids and no held session ids, only the scope, counts and times. `all` keeps its own record
 * and erases the person's older ones (finished, or cut short by a restart); account deletion erases them all.
 */
const crypto = require('crypto');

const SCOPES = {
    view: ['session_id', 'subject'], session: ['session_id'], task: ['task_id'], workspace: ['actor_id'], agent: ['actor_id'], all: [],
};
const FORMS = {
    session_id: /^ses_[0-9A-HJKMNP-TV-Z]{26}$/, subject: /^usr_[0-9A-HJKMNP-TV-Z]{26}$/,
    task_id: /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/, actor_id: /^act_[0-9A-HJKMNP-TV-Z]{26}$/,
};
const DELETED = 'deleted by its person';
const KEEP_MS = 30 * 24 * 3600 * 1000;      // records older than this are pruned
const STALE_MS = 15 * 60 * 1000;            // a record still `running` after this was cut short (Run restarted)
const LIST_MAX = 20;
// The row may go: the session has ended, Bot no longer holds its desk, and Billing has settled (or never had) its money.
const ERASABLE = "state = 'ended' AND desk_cleanup_after IS NULL AND (billing_state IS NULL OR billing_state NOT IN ('quoted', 'held'))";

class DeletionError extends Error {
    constructor(status, code, detail) { super(detail); this.status = status; this.code = code; this.detail = detail; }
}

/** The request's scope and target, or a DeletionError: an unknown scope or field is refused, never ignored. */
function parse(body) {
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const need = typeof b.scope === 'string' && Object.hasOwn(SCOPES, b.scope) ? SCOPES[b.scope] : null;
    if (!need) throw new DeletionError(422, 'run.deletion.scope', `scope is one of ${Object.keys(SCOPES).join(', ')}`);
    const extra = Object.keys(b).find((k) => k !== 'scope' && !need.includes(k));
    if (extra) throw new DeletionError(422, 'run.deletion.invalid', `${b.scope} does not take ${extra}`.slice(0, 120));
    const target = {};
    for (const k of need) {
        if (typeof b[k] !== 'string' || !FORMS[k].test(b[k])) throw new DeletionError(422, 'run.deletion.invalid', `${b.scope} needs a valid ${k}`);
        target[k] = b[k];
    }
    return { scope: b.scope, target };
}

function createDeletion({ db, sessions, now = () => Date.now(), log = console }) {
    // The account erase for `all` leaves run_sessions alone: this module erases the sessions it has stopped itself, and
    // keeps the ones whose desk may still be on its machine (or that opened while it ran) until they are stopped.
    // run_deletions is kept too: the record of this very deletion is in it (`all` erases the older ones itself).
    const erasing = require('../account-data').create({ db, log, keep: ['run_sessions', 'run_deletions'] });

    function record(scope, target) {
        const erased = {};
        return {
            deletion_id: `del_${crypto.randomUUID()}`, scope, target,
            revoked: { sessions_stopped: 0, shares: 0, control_taken_back: 0 }, erased, retained: {}, held: [],
            add(kind, n) { if (n) erased[kind] = (erased[kind] || 0) + n; },
        };
    }

    /** One session: shares revoked, the desk stopped, then what it left erased (or held while its desk is cleaned up). */
    async function eraseSession(row, rec, save) {
        rec.revoked.shares += await db.exec('DELETE FROM run_session_control_guests WHERE session_id = $1', [row.id]);
        if (row.state !== 'ended') {
            const ended = await sessions.finish(row, 'ended', DELETED, { save, retryRelease: true });
            if (ended && ended.state === 'ended') rec.revoked.sessions_stopped++;
        }
        rec.add('run_session_actions', await db.exec('DELETE FROM run_session_actions WHERE session_id = $1', [row.id]));
        rec.add('run_session_fill_requests', await db.exec('DELETE FROM run_session_fill_requests WHERE session_id = $1', [row.id]));
        const gone = await db.exec(`DELETE FROM run_sessions WHERE id = $1 AND owner = $2 AND ${ERASABLE}`, [row.id, row.owner]);
        if (gone) { rec.add('run_sessions', gone); return; }
        // Not erased: held while its desk cleanup is due or its money unsettled, unless another request erased it meanwhile.
        const kept = await db.maybe('SELECT state, desk_cleanup_after FROM run_sessions WHERE id = $1', [row.id]);
        if (kept) rec.held.push({ session_id: row.id, reason: kept.state === 'ended' && kept.desk_cleanup_after == null ? 'billing' : 'desk_cleanup' });
    }

    async function sessionsWhere(owner, column, value) {
        return (await db.many(`SELECT id FROM run_sessions WHERE owner = $1 AND ${column} = $2 ORDER BY created_at`, [owner, value]))
            .map((r) => r.id);
    }

    /** Delete what `body` names for `owner` (user:usr_…). → the completion record, also kept (without ids) for `list`. */
    async function run(owner, body) {
        const { scope, target } = parse(body);
        const rec = record(scope, target);
        const started = now();
        await db.exec('DELETE FROM run_deletions WHERE started_at < $1', [started - KEEP_MS]);
        await db.exec('INSERT INTO run_deletions (id, owner, scope, started_at) VALUES ($1, $2, $3, $4)', [rec.deletion_id, owner, scope, started]);
        let out;
        try {
            out = await erase(owner, rec);
            // `all` erases the person's other records too: the finished ones, and one still `running` that Run left when it
            // restarted (the list shows it `interrupted`). Only a deletion that may still be running beside this one stays.
            if (scope === 'all') await db.exec("DELETE FROM run_deletions WHERE owner = $1 AND id <> $2 AND (state <> 'running' OR started_at < $3)", [owner, rec.deletion_id, started - STALE_MS]);
        } catch (err) {
            // Nothing was done for a refused request (another person's session): no record. Anything else may have
            // done part of the work, so the record says it failed, never that it finished.
            try {
                if (err instanceof DeletionError) await db.exec('DELETE FROM run_deletions WHERE id = $1', [rec.deletion_id]);
                else await db.exec("UPDATE run_deletions SET state = 'failed', completed_at = $2 WHERE id = $1", [rec.deletion_id, now()]);
            } catch (e) { log.warn(`[Run] deletion ${rec.deletion_id}: its record could not be closed (${e.code || e.message})`); }
            throw err;
        }
        // An UPDATE, never an insert: if the account was erased meanwhile, the record stays gone with it. The work is done
        // by now, so a record that cannot be closed is logged (it lists as `interrupted`) and the answer is still the
        // completion record, never an error for a deletion that finished.
        try {
            await db.exec("UPDATE run_deletions SET state = 'done', revoked = $2::jsonb, erased = $3::jsonb, retained = $4::jsonb, held = $5, complete = $6, completed_at = $7 WHERE id = $1",
                [rec.deletion_id, JSON.stringify(out.revoked), JSON.stringify(out.erased), JSON.stringify(out.retained), out.held.length, out.complete, Date.parse(out.completed_at)]);
        } catch (e) { log.warn(`[Run] deletion ${rec.deletion_id}: its record could not be closed (${e.code || e.message})`); }
        return out;
    }

    /** The person's deletions of the last 30 days, newest first: what each did and whether it finished. */
    async function list(owner) {
        const t = now();
        const rows = await db.many(`SELECT id, scope, state, revoked, erased, retained, held, complete, started_at, completed_at FROM run_deletions
            WHERE owner = $1 AND started_at >= $2 ORDER BY started_at DESC, id DESC LIMIT ${LIST_MAX}`, [owner, t - KEEP_MS]);
        const iso = (ms) => ms == null ? null : new Date(Number(ms)).toISOString();
        return rows.map((r) => ({
            deletion_id: r.id, scope: r.scope,
            state: r.state === 'running' && t - Number(r.started_at) > STALE_MS ? 'interrupted' : r.state,
            revoked: r.revoked, erased: r.erased, retained: r.retained, held: Number(r.held), complete: r.complete === true,
            started_at: iso(r.started_at), completed_at: iso(r.completed_at),
        }));
    }

    async function erase(owner, rec) {
        const { scope, target } = rec;
        const person = owner.slice(5);
        const each = async (ids, save) => { for (const id of ids) { const row = await sessions.get(id); if (row && row.owner === owner) await eraseSession(row, rec, save); } };
        if (scope === 'view' || scope === 'session') {
            const row = await sessions.get(target.session_id);
            if (!row || row.owner !== owner) throw new DeletionError(404, 'run.session.not_found', 'no such session of yours');
            if (scope === 'session') await eraseSession(row, rec, true);
            else {
                rec.revoked.shares += await db.exec('DELETE FROM run_session_control_guests WHERE session_id = $1 AND subject = $2', [row.id, target.subject]);
                const holder = row.control_lease && row.control_lease.holder;
                if (row.state !== 'ended' && holder && holder.kind === 'person' && holder.subject === target.subject) {
                    // The grant is already gone, so they can send nothing more; this only tidies who holds the controls.
                    try { await sessions.takeControl(row); rec.revoked.control_taken_back++; } catch { /* ended or paused by a fill */ }
                }
            }
        } else if (scope === 'task') {
            await each(await sessionsWhere(owner, 'task_id', target.task_id), true);
        } else if (scope === 'workspace' || scope === 'agent') {
            // The agent identity goes with its sessions: their shares go before its desk is stopped.
            if (scope === 'agent') rec.revoked.shares += await db.exec('DELETE FROM run_session_control_guests WHERE session_id IN (SELECT id FROM run_sessions WHERE owner = $1 AND actor_id = $2)', [owner, target.actor_id]);
            const dropped = await sessions.dropProfile(owner, target.actor_id);
            rec.revoked.sessions_stopped += dropped.stopped;
            rec.add('run_actor_profiles', dropped.erased);
            if (scope === 'agent') await each(await sessionsWhere(owner, 'actor_id', target.actor_id), false);
            else {
                // A desk Bot did not confirm ending still holds the agent's live sign-ins until the cleanup ends it.
                for (const { id } of await db.many('SELECT id FROM run_sessions WHERE owner = $1 AND actor_id = $2 AND desk_cleanup_after IS NOT NULL ORDER BY created_at', [owner, target.actor_id])) rec.held.push({ session_id: id, reason: 'desk_cleanup' });
            }
        } else {
            rec.revoked.shares += await db.exec('DELETE FROM run_session_control_guests WHERE session_id IN (SELECT id FROM run_sessions WHERE owner = $1)', [owner]);
            const open = await db.many("SELECT id FROM run_sessions WHERE owner = $1 AND state <> 'ended'", [owner]);
            for (const { id } of open) {
                const ended = await sessions.finish(await sessions.get(id), 'ended', DELETED, { save: false, retryRelease: true });
                if (ended && ended.state === 'ended') rec.revoked.sessions_stopped++;
            }
            // A session opened while those stopped is stopped now too; a desk Bot may still be starting or holding keeps
            // its session row (and with it the cleanup that ends the desk): what it left is erased now, the row when the
            // same request comes again.
            await each((await db.many(`SELECT id FROM run_sessions WHERE owner = $1 AND NOT (${ERASABLE}) ORDER BY created_at`, [owner])).map((r) => r.id), false);
            rec.add('run_sessions', await db.exec(`DELETE FROM run_sessions WHERE owner = $1 AND ${ERASABLE}`, [owner]));
            // One opened after that is not erased under its running desk: it is held, and the same request stops it.
            for (const { id } of await db.many("SELECT id FROM run_sessions WHERE owner = $1 AND state <> 'ended' ORDER BY created_at", [owner])) {
                if (!rec.held.some((h) => h.session_id === id)) rec.held.push({ session_id: id, reason: 'open' });
            }
            const counts = await erasing.erase([person]);
            for (const [k, n] of Object.entries(counts.erased || {})) rec.add(k, n);
            Object.assign(rec.retained, counts.retained || {});
        }
        const { add: _add, ...out } = rec;
        return { ...out, complete: rec.held.length === 0, completed_at: new Date(now()).toISOString() };
    }

    return { run, list };
}

module.exports = { createDeletion, parse, DeletionError, SCOPES };
