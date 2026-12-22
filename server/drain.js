'use strict';

/**
 * Drain before an update (Agent Systems plan II.21, "Update and rollback": drain new admissions, checkpoint
 * supported active work, then update the pinned binaries/images).
 *
 * Off unless RUN_DRAIN_FILE names a path. While a file exists at that path, Run admits no new work: POST /sessions,
 * POST /jobs and POST /races answer 503 `run.draining` with Retry-After. Everything already admitted carries on —
 * reading, control commands, saving sign-ins, ending a session, cancelling a job — so a person's open desk and its
 * private state are untouched while the operator waits for it to finish or checkpoints it.
 *
 * The flag is a file, not an environment variable, so turning it on or off needs no restart:
 *
 *   touch "$RUN_DRAIN_FILE"    # drain; /api/health says draining: true
 *   rm "$RUN_DRAIN_FILE"       # admit again
 */
const fs = require('fs');
const { http } = require('openvibe-contracts');

const ADMISSIONS = new Set(['/sessions', '/jobs', '/races']);
const RETRY_AFTER_S = 60;

function createDrain({ file = null } = {}) {
    const path = file ? String(file) : null;
    const active = () => Boolean(path) && fs.existsSync(path);
    const status = () => ({ configured: Boolean(path), draining: active() });

    /** Mounted on /api/v1: refuses only the routes that admit new work, and only while the flag file exists. */
    function middleware(req, res, next) {
        if (req.method !== 'POST' || !ADMISSIONS.has(req.path.replace(/\/+$/, '')) || !active()) return next();
        res.setHeader('Retry-After', String(RETRY_AFTER_S));
        return http.sendProblem(res, 503, 'run.draining', {
            detail: 'Run is being updated and takes no new work for now. What is already running carries on. Try again in a minute.',
            ctx: req.ov,
        });
    }

    return { active, status, middleware, retryAfterS: RETRY_AFTER_S };
}

module.exports = { createDrain, ADMISSIONS };
