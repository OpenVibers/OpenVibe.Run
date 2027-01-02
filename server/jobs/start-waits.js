'use strict';

/**
 * A job that names its earliest start (starts_at) waits for it in a durable time wait, not in a loop that asks the
 * clock (plan 377). The wait is openvibe-sdk/events createPgWaits on Run's own event_waits table
 * (migrations/0050_job_start_waits.sql), so nothing polls a held job and it is released exactly once.
 *
 *   hold(t, row, at)      in the create's transaction: a wait until row.starts_ms, and the row held by it
 *   endHold(t, row, at)   in the cancel's transaction: the held job's wait ends with it (Stop waiting)
 *   contractPart(body)    starts_at read by Run before the pinned contract, which does not have it yet
 *   startOf(body, at)     the start a create names; refused while RUN_JOB_START_WAITS is off (the default)
 *   checkInputs(ms, refs) a job whose inputs are in the input store is refused any start still ahead
 *   createStartSweep()    the deadline sweep: waits due → jobs released, whatever the switch says now
 *
 * The wait's end hands on through onEnd, in the same transaction as the wait's own transition: release() clears
 * held_by_wait, and only for that wait's own job while it is still queued, so the poller places it on its next tick.
 * A cancelled job, a job its ttl already ended, or a wait that ended by Stop waiting releases nothing. A wait past its
 * deadline that Stop waiting reaches ends as the deadline says (woken), and still releases nothing: the cancel moved the
 * job out of queued first, in the same transaction.
 *
 * A job is held for any start still ahead, however near: never placed before it. A start with more than millisecond
 * precision is read rounded up to the next millisecond, so the wait never ends before the start the caller named.
 */
const { createPgWaits } = require('openvibe-sdk/events');
const { TTL_SEC: INPUT_LIFE_SEC } = require('openvibe-sdk/job-inputs');
const { fail, iso } = require('../util');

function eventConsumer(config, db, now) {
    const waits = waitsOn(db, now);
    return async (event) => {
        if (!config.events.waitTopics.includes(event.event_type)) return 'ignored:type';
        return (await waits.offer(event)).length ? 'woken' : 'unmatched';
    };
}

/** The longest a job may wait for its start: createPgWaits' own longest wait (maxMs, 7 days). */
const LONGEST_MS = 7 * 24 * 3600_000;
const ownerOf = (projectId) => `run:${projectId}`;

/** onEnd: the wait woke, so its own job — still queued and still held by this wait — may be placed. */
async function release(wait, t, at) {
    if (wait.status !== 'woken' || !wait.ref) return;
    await t.query(
        `UPDATE run_jobs SET held_by_wait = NULL, updated_at = $3 WHERE id = $1 AND held_by_wait = $2 AND state = 'queued'`,
        [wait.ref, wait.id, at]);
}

/**
 * Every job still held by a wait that has already woken is released, and that wait marked handed on: the release is
 * read from the wait's stored end, not only from onEnd. openvibe-sdk/events expire() claims one due wait with
 * `UPDATE … WHERE id IN (SELECT … LIMIT 1 FOR UPDATE SKIP LOCKED)`, which PostgreSQL may run again for each row, so
 * one statement can wake many due waits and hand on only the first; the others end woken, unacknowledged, with
 * their jobs held until their ttl. A cancelled job, or one moved out of queued, is left as it is. Read from the waits
 * not yet handed on (the event_waits_unacked index), then each job by its id, so a tick never scans run_jobs.
 */
async function releaseWoken(q, at) {
    return q.many(
        `WITH freed AS (
             UPDATE run_jobs j SET held_by_wait = NULL, updated_at = $1
               FROM (SELECT id, ref FROM event_waits
                      WHERE status <> 'waiting' AND acked_at IS NULL AND lease_until IS NOT NULL AND status = 'woken') w
              WHERE j.id = w.ref AND j.held_by_wait = w.id AND j.state = 'queued'
          RETURNING w.id)
         UPDATE event_waits SET acked_at = $1, lease_until = NULL
          WHERE id IN (SELECT id FROM freed) AND acked_at IS NULL
         RETURNING id, ref`, [at]);
}

/**
 * The one form of starts_at run.job-create-request@1 1.1.0 takes (OpenVibe.Contracts #596): an RFC 3339 date-time with its
 * offset as openvibe-sdk createPgWaits reads it (upper-case T and Z, at most nine fractional digits, never a :60 second).
 */
const STARTS_AT_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-5][0-9](\.[0-9]{1,9})?(Z|[+-][0-9]{2}:[0-9]{2})$/;

/**
 * The create body the pinned contract is asked about. The released run.job-create-request@1 (1.0.0, every
 * openvibe-contracts tag to v0.504.0) has no starts_at and forbids extras, so a body naming one would be 400 whatever the
 * switch says. Run therefore reads starts_at itself, before the contract: refused 422 while RUN_JOB_START_WAITS is off,
 * else held to 1.1.0's own definition (a string in STARTS_AT_RE, or 400 like any field the contract refuses), and the
 * rest of the body — and only the rest — goes to the released contract, which still refuses every other unknown field.
 * Nothing is dropped: the caller's body, starts_at included, is what Run stores and compares a repeat on. Remove this with
 * the pin that carries 1.1.0. → { rest, errors } (errors: contract-shaped, empty when starts_at is well formed).
 */
function contractPart(body, { enabled }) {
    if (!Object.prototype.hasOwnProperty.call(body, 'starts_at')) return { rest: body, errors: [] };
    if (!enabled) fail(422, 'run.job.starts_at_off', 'Run does not hold jobs for a start time here yet; send the job without starts_at');
    const { starts_at: startsAt, ...rest } = body;
    const ok = typeof startsAt === 'string' && STARTS_AT_RE.test(startsAt);
    return { rest, errors: ok ? [] : [{ path: '/starts_at', message: 'must be an RFC 3339 date-time with its offset (upper-case T and Z, at most nine fractional digits)' }] };
}

const waitsOn = (q, now) => createPgWaits(q, { now, maxMs: LONGEST_MS, onEnd: (wait, t) => release(wait, t, now()) });

/**
 * The start a create body names, checked before anything is stored → epoch ms, or null when it names none. Refused
 * while the sweep is off (nothing would ever release the job), unreadable, or further away than the longest wait.
 */
function startOf(body, at, { enabled }) {
    if (body.starts_at === undefined || body.starts_at === null) return null;
    if (!enabled) fail(422, 'run.job.starts_at_off', 'Run does not hold jobs for a start time here yet; send the job without starts_at');
    let ms = typeof body.starts_at === 'string' ? Date.parse(body.starts_at) : NaN;
    if (!Number.isFinite(ms)) fail(422, 'run.invalid_input', 'starts_at is an RFC 3339 date-time with its offset');
    // Date.parse drops the digits past the millisecond: a start such as …:00.123000001Z is read as …:00.124Z, never early.
    const sub = /\.[0-9]{3}([0-9]+)/.exec(body.starts_at);
    if (sub && /[1-9]/.test(sub[1])) ms += 1;
    if (ms > at + LONGEST_MS) fail(422, 'run.job.starts_too_late', `starts_at is at most ${LONGEST_MS / 86_400_000} days ahead`);
    return ms;
}

/**
 * A job whose big inputs are in the input store (server/jobs/input-refs.js) is refused any start still ahead (one it
 * would be held for). The store keeps the bytes at most INPUT_LIFE_SEC (2 h) from their put(), and that put() may have
 * been any time before `at`: the store answers only whether the bytes are there, not how long they stay, and the
 * descriptor's expires_at is the caller's, never trusted. So no wait, however short, is known to end before the bytes
 * go, and a held job would only be released to fail run.job.input_gone. Refused before anything is stored; a start
 * already come is placed at once, as without starts_at. `at` is the create's own clock, the one hold() is given.
 */
function checkInputs(startsMs, refs, at) {
    if (startsMs == null || !refs) return;
    if (startsMs > at) {
        fail(422, 'run.job.starts_after_inputs', `a job whose inputs are in the input store cannot wait for a later start: the store keeps them at most ${INPUT_LIFE_SEC / 3600} hours from their put, which may run out first; put them at the start and send the job then`);
    }
}

/** In the create's transaction, for a job just inserted: hold it in a wait until its start. A failure rolls the job back. */
async function hold(t, row, at) {
    const startsMs = row.starts_ms == null ? null : Number(row.starts_ms);
    const event = row.job.waits_for;
    if (!event && (startsMs == null || startsMs <= at)) return row;
    let wait;
    try {
        wait = await waitsOn(t, () => at).create({
            owner: ownerOf(row.project_id), ref: row.id, line: `Waiting to start job ${row.id}`,
            ...(event ? { until: { topic: event.topic }, filter: event.filter, timeoutMs: Number(row.ttl_ms), onTimeout: 'fail' }
                : { until: { at: iso(startsMs) } }),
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
 * createStartSweep({ config, db, now, log }) → { enabled, sweep() }. Each poller tick ends the waits whose start came,
 * each in its own transaction with its job's release. `enabled` is RUN_JOB_START_WAITS (off by default), which only
 * decides whether a create may name a start: a job held while it was on and turned off since is still released at its
 * start, never left queued until its ttl. Off with nothing ever held, the sweep finds no wait and changes nothing.
 */
function createStartSweep({ config, db, now = () => Date.now(), log = console }) {
    const enabled = Boolean(config && config.dispatch && config.dispatch.startWaits);
    const waits = waitsOn(db, now);
    async function sweep() {
        let ended = [];
        try { ended = await waits.expire({ limit: 200 }); } catch (e) {
            // A release that failed leaves its wait waiting: the next tick tries it again, and the job stays held.
            log.warn(`[Run] start waits: ${e.code || e.message}`);
        }
        // The waits that woke without their release (releaseWoken above): their jobs are released here, this tick.
        try { await releaseWoken(db, now()); } catch (e) { log.warn(`[Run] start waits: release: ${e.code || e.message}`); }
        return ended;
    }
    return { enabled, sweep };
}

module.exports = { eventConsumer, contractPart, startOf, checkInputs, hold, endHold, createStartSweep, release, releaseWoken, LONGEST_MS };
