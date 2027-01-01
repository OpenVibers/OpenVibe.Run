'use strict';
/**
 * Scoped deletion (plan new 53; Agent Systems Plan II.21 "Deletion"): the person chooses what goes, Run takes away
 * access before it erases anything, and answers a completion record of what it revoked, erased and still holds.
 *
 *   view       { session_id, subject }  one person's share of one session: the grant goes, and the controls come back
 *                                       to the owner if that person held them
 *   session    { session_id }           one session: its shares go, its desk stops, then its timeline, fill requests,
 *                                       snapshots, process output and the session itself are erased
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
 * used uncharged and the person's hold never given back. One whose settle Billing left unresolved keeps its row for good,
 * with Billing's answer, as the money record an operator reconciles from: it is counted under `retained`
 * (run_sessions_unresolved), not `held`, since no later request can finish it, and what it said about the task is
 * cleared. Desk time already queued for Billing stays, as with account deletion: it is the money record.
 */
const crypto = require('crypto');
const accountData = require('../account-data');

const SCOPES = {
    view: ['session_id', 'subject'], session: ['session_id'], task: ['task_id'], workspace: ['actor_id'], agent: ['actor_id'], all: [],
};
const FORMS = {
    session_id: /^ses_[0-9A-HJKMNP-TV-Z]{26}$/, subject: /^usr_[0-9A-HJKMNP-TV-Z]{26}$/,
    task_id: /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/, actor_id: /^act_[0-9A-HJKMNP-TV-Z]{26}$/,
};
const DELETED = 'deleted by its person';
// The row may go: the session has ended, Bot no longer holds its desk, and Billing has settled (or never had) its money.
const { ERASABLE, CLEARED } = accountData;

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

function createDeletion({ db, sessions, now = () => Date.now(), events = null, stream = null, outbox = null }) {
    // The account erase for `all` leaves run_sessions alone: this module erases the sessions it has stopped itself, and
    // keeps the ones whose desk may still be on its machine (or that opened while it ran) until they are stopped. The
    // queued jobs it ends get their run.job.cancelled and their stream's end (events, stream: the app's); the controls
    // the person held on another's session go back to its owner with its run.session.control_lease_changed (outbox).
    const erasing = accountData.create({ db, keep: ['run_sessions'], events, stream, outbox, now });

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
        // Its snapshots (run_session_snapshots) are its record too: its shape, desk and origins, and a restore that
        // would reopen the session the person deleted.
        rec.add('run_session_snapshots', await db.exec('DELETE FROM run_session_snapshots WHERE session_id = $1 AND owner = $2', [row.id, row.owner]));
        // Its process output too (item 125): a held row keeps no output, so it goes now and not with the row.
        rec.add('session_output_chunks', await db.exec('DELETE FROM session_output_chunks WHERE session_id = $1', [row.id]));
        const gone = await db.exec(`DELETE FROM run_sessions WHERE id = $1 AND owner = $2 AND ${ERASABLE}`, [row.id, row.owner]);
        if (gone) { rec.add('run_sessions', gone); return; }
        // Not erased: held while its desk cleanup is due or its money unsettled, unless another request erased it meanwhile.
        const kept = await db.maybe('SELECT state, desk_cleanup_after, billing_state FROM run_sessions WHERE id = $1', [row.id]);
        if (kept && kept.state === 'ended' && kept.desk_cleanup_after == null && kept.billing_state === 'unresolved') {
            await db.exec(`UPDATE run_sessions SET ${CLEARED} WHERE id = $1 AND owner = $2`, [row.id, row.owner]);
            rec.retained.run_sessions_unresolved = (rec.retained.run_sessions_unresolved || 0) + 1;
            return;
        }
        if (kept) rec.held.push({ session_id: row.id, reason: kept.state === 'ended' && kept.desk_cleanup_after == null ? 'billing' : 'desk_cleanup' });
    }

    async function sessionsWhere(owner, column, value) {
        return (await db.many(`SELECT id FROM run_sessions WHERE owner = $1 AND ${column} = $2 ORDER BY created_at`, [owner, value]))
            .map((r) => r.id);
    }

    /** Delete what `body` names for `owner` (user:usr_…). → the completion record. */
    async function run(owner, body) {
        const { scope, target } = parse(body);
        const rec = record(scope, target);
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
            rec.add('session_output_chunks', await db.exec(`DELETE FROM session_output_chunks WHERE session_id IN (SELECT id FROM run_sessions WHERE owner = $1 AND ${ERASABLE})`, [owner]));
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

    return { run };
}

module.exports = { createDeletion, parse, DeletionError, SCOPES };
