'use strict';

/**
 * A job that names its earliest start (starts_at) waits for it in a durable time wait, not in a loop that asks the
 * clock (plan 377). The wait is openvibe-sdk/events createPgWaits on Run's own event_waits table
 * (migrations/0043_job_start_waits.sql), so nothing polls a held job and it is released exactly once.
 *
 *   hold(t, row, at)      in the create's transaction: a wait until row.starts_ms, and the row held by it
 *   endHold(t, row, at)   in the cancel's transaction: the held job's wait ends with it (Stop waiting)
 *   createStartSweep()    the deadline sweep (RUN_JOB_START_WAITS=on; off by default): waits due → jobs released
 *
 * The wait's end hands on through onEnd, in the same transaction as the wait's own transition: release() clears
 * held_by_wait, and only for that wait's own job while it is still queued, so the poller places it on its next tick.
 * A cancelled job, a job its ttl already ended, or a wait that ended by Stop waiting releases nothing. A wait past its
 * deadline that Stop waiting reaches ends as the deadline says (woken), and still releases nothing: the cancel moved the
 * job out of queued first, in the same transaction.
 *
 * A job is held only for a start more than a second away: a nearer one is placed on the next tick anyway.
 */
const { createPgWaits } = require('openvibe-sdk/events');
const { fail, iso } = require('../util');

/** The longest a job may wait for its start: createPgWaits' own longest wait (maxMs, 7 days). */
const LONGEST_MS = 7 * 24 * 3600_000;
const NEAR_MS = 1000;
const ownerOf = (projectId) => `run:${projectId}`;

/** onEnd: the wait woke, so its own job — still queued and still held by this wait — may be placed. */
async function release(wait, t, at) {
    if (wait.status !== 'woken' || !wait.ref) return;
    await t.query(
        `UPDATE run_jobs SET held_by_wait = NULL, updated_at = $3 WHERE id = $1 AND held_by_wait = $2 AND state = 'queued'`,
        [wait.ref, wait.id, at]);
}

const waitsOn = (q, now) => createPgWaits(q, { now, maxMs: LONGEST_MS, onEnd: (wait, t) => release(wait, t, now()) });

/**
 * The start a create body names, checked before anything is stored → epoch ms, or null when it names none. Refused
 * while the sweep is off (nothing would ever release the job), unreadable, or further away than the longest wait.
 */
function startOf(body, at, { enabled }) {
    if (body.starts_at === undefined || body.starts_at === null) return null;
    if (!enabled) fail(422, 'run.job.starts_at_off', 'Run does not hold jobs for a start time here yet; send the job without starts_at');
    const ms = typeof body.starts_at === 'string' ? Date.parse(body.starts_at) : NaN;
    if (!Number.isFinite(ms)) fail(422, 'run.invalid_input', 'starts_at is an RFC 3339 date-time with its offset');
    if (ms > at + LONGEST_MS) fail(422, 'run.job.starts_too_late', `starts_at is at most ${LONGEST_MS / 86_400_000} days ahead`);
    return ms;
}

/** In the create's transaction, for a job just inserted: hold it in a wait until its start. A failure rolls the job back. */
async function hold(t, row, at) {
    const startsMs = row.starts_ms == null ? null : Number(row.starts_ms);
    if (startsMs == null || startsMs <= at + NEAR_MS) return row;
    let wait;
    try {
        wait = await waitsOn(t, () => at).create({
            owner: ownerOf(row.project_id), ref: row.id, until: { at: iso(startsMs) }, line: `Waiting to start job ${row.id}`,
        });
    } catch (e) {
        if (e && e.code === 'events.wait_limit') fail(429, 'run.job.starts_limit', 'this project already has as many jobs waiting for their start as it may');
        throw e;
    }
    return t.one('UPDATE run_jobs SET held_by_wait = $2 WHERE id = $1 RETURNING *', [row.id, wait.id]);
}

/** In the cancel's transaction, after the job left queued: its wait ends too, so it no longer counts as open. */
async function endHold(t, row, at) {
    if (!row || !row.held_by_wait) return null;
    return waitsOn(t, () => at).cancel(ownerOf(row.project_id), row.held_by_wait);
}

/**
 * createStartSweep({ config, db, now, log }) → { enabled, sweep() }. Off unless RUN_JOB_START_WAITS=on: then each
 * poller tick ends the waits whose start came, each in its own transaction with its job's release.
 */
function createStartSweep({ config, db, now = () => Date.now(), log = console }) {
    const enabled = Boolean(config && config.dispatch && config.dispatch.startWaits);
    const waits = enabled ? waitsOn(db, now) : null;
    async function sweep() {
        if (!enabled) return [];
        try { return await waits.expire({ limit: 200 }); } catch (e) {
            // A release that failed leaves its wait waiting: the next tick tries it again, and the job stays held.
            log.warn(`[Run] start waits: ${e.code || e.message}`);
            return [];
        }
    }
    return { enabled, sweep };
}

module.exports = { startOf, hold, endHold, createStartSweep, release, LONGEST_MS };
