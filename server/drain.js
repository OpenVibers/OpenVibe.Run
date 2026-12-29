'use strict';

/**
 * Drain before an update (Agent Systems plan II.21, "Update and rollback": drain new admissions, checkpoint
 * supported active work, then update the pinned binaries/images).
 *
 * Off unless RUN_DRAIN_FILE names a path. While a file exists at that path, Run admits no new work, from any
 * producer: POST /sessions, POST /jobs, POST /races and POST /workflows/:id/runs answer 503 `run.draining` with
 * Retry-After, and the checks tick leaves its waiting check jobs waiting (they are queued once the file is gone).
 * Everything already admitted carries on — reading, control commands, saving sign-ins, ending a session, cancelling
 * a job, placing what is queued — and a repeat of an admitted create with its idempotency key still answers the job or session it made,
 * so a client that lost the first answer can find its work again.
 *
 * Every producer creates inside admit(): the gate is read in the same transaction that writes the new row, as late
 * as it can be, and the admission counts as pending until that transaction has settled. /api/health reports
 * `draining` (the file is there) and `drained` (the file is there and no admission is pending), so an operator
 * waits for `drained: true` before updating: once it is true, nothing new can be written until the file goes.
 *
 * The flag is a file, not an environment variable, so turning it on or off needs no restart:
 *
 *   touch "$RUN_DRAIN_FILE"    # drain; wait for /api/health to say drained: true
 *   rm "$RUN_DRAIN_FILE"       # admit again
 */
const fs = require('fs');

const RETRY_AFTER_S = 60;
const DETAIL = 'Run is being updated and takes no new work for now. What is already running carries on. Try again in a minute.';

/** The refusal every producer throws: a 503 problem the API's error handlers send with Retry-After. */
function drainingError() {
    const err = new Error(DETAIL);
    Object.assign(err, { status: 503, code: 'run.draining', detail: DETAIL, retryAfterS: RETRY_AFTER_S });
    return err;
}

function createDrain({ file = null } = {}) {
    const path = file ? String(file) : null;
    let pending = 0;
    const active = () => Boolean(path) && fs.existsSync(path);
    const status = () => {
        const draining = active();
        return { configured: Boolean(path), draining, drained: draining && pending === 0, pending };
    };

    /**
     * Run one admission: `fn` creates the new work in its own transaction and calls refuseNew() just before that
     * transaction commits, for a row it newly created (never for an idempotent repeat). It is pending from the
     * first call until it settles, whatever the outcome, so status() never says drained while one is in flight.
     */
    async function admit(fn) {
        pending += 1;
        try { return await fn(); } finally { pending -= 1; }
    }

    /** Throws run.draining while the flag file exists; inside admit(), before the new row commits. */
    function refuseNew() {
        if (active()) throw drainingError();
    }

    return { active, status, admit, refuseNew, retryAfterS: RETRY_AFTER_S };
}

module.exports = { createDrain, drainingError, RETRY_AFTER_S };
