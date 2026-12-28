'use strict';
/**
 * The people whose account was erased in the last two hours (run_erased_subjects, migrations/0053): a job is never
 * queued, and a session never opened, for one of them.
 *
 * A delegated submit (a first-party service acting for a person, server/api/auth.js) rests on Network's answer that
 * the person is a member of the project, which Run caches for a minute (server/network.js). A submit that read that
 * answer before the person's account was erased, and commits after the erasure, would otherwise leave a job queued
 * under the person's own id, its arguments untouched, and send it. So the erasure (server/account-data.js) writes the
 * person's id here under an advisory lock on it, and every insert of a job for a person (server/jobs/store.js put())
 * takes the same lock shared and reads the mark first: a submit that got the lock first committed before the erasure
 * read the person's jobs, so the erasure cancels and tombstones it; one that waited sees the mark and is refused.
 *
 * A session is opened with the person's own sign-in, which Run verifies by itself (server/api/auth.js): Network's access
 * token lives an hour, and Run takes one up to 30 s past its expiry (openvibe-sdk verifyUserToken clockSkewSec). So
 * the session create checks the same mark (server/sessions/service.js createAdmitted()).
 *
 * A mark lives two hours: longer than any token Run would still take from the person (an hour and 30 s), and many
 * times the cached answer's minute. The deleted accounts' sweep removes older ones (server/jobs/args-end.js start(),
 * server/account-data.js sweepErased()).
 */
const KEEP_MS = 2 * 3600_000;
const PERSON = /^user:usr_[0-9A-HJKMNP-TV-Z]{26}$/;

const key = (form) => `run-erased:${form}`;

/** The erasure's lock on these subjects (user:usr_…), held until its transaction ends, in a fixed order. */
async function lock(t, forms) {
    for (const f of [...new Set(forms)].sort()) await t.maybe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key(f)]);
}

/** Inside the erasure's transaction, after lock(): the subjects are marked erased at `at`. */
async function mark(t, forms, at) {
    for (const f of new Set(forms)) {
        await t.exec(`INSERT INTO run_erased_subjects (subject, erased_at) VALUES ($1, $2)
            ON CONFLICT (subject) DO UPDATE SET erased_at = excluded.erased_at`, [f, at]);
    }
}

/**
 * Inside a submit's transaction, before its job row is written: whether the requester's account was erased. Waits
 * while an erasure of the same person runs (the shared side of lock()). Only a person's id is looked up.
 */
async function erased(t, requester) {
    if (!PERSON.test(String(requester || ''))) return false;
    await t.maybe('SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))', [key(requester)]);
    return Boolean(await t.maybe('SELECT 1 AS one FROM run_erased_subjects WHERE subject = $1', [requester]));
}

/** The marks older than KEEP_MS go. → rows */
const prune = (db, now = Date.now()) => db.exec('DELETE FROM run_erased_subjects WHERE erased_at <= $1', [now - KEEP_MS]);

module.exports = { lock, mark, erased, prune, KEEP_MS };
