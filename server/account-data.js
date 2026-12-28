'use strict';
/**
 * Account export and deletion → Run (ADR-033; openvibe-sdk/account-data).
 *
 * Run keeps two things about a person:
 *
 * - their open browser sessions (run_sessions, server/sessions/), keyed `owner = user:usr_…`. The export carries each
 *   session's settings and timing, never its ticket or stream secret; deletion removes them, except a desktop whose
 *   money Billing has not settled yet (billing_state quoted or held, SETTLED below): settleDue charges the minutes used
 *   and gives the hold back from that row (server/sessions/billing.js), so it stays as the money record, counted as
 *   retained. Scoped deletion's `all` keeps the same rows by the same rule (server/sessions/deletion.js).
 * - the sessions where they were explicitly granted controls (run_session_control_guests); deletion removes those grants.
 * - the jobs they submitted (run_jobs.requester = `user:usr_…`). The export carries the job, its result and its
 *   timings; the placement counts learned about their jobs (placement_outcomes) leave with them too; the row itself stays, because it is the project's record of the work and of what it cost, but the
 *   requester becomes `user:deleted`, so the job no longer leads to a person, and its arguments (what the person sent:
 *   a prompt, a clip, an input ref) are removed: now for a job that has ended, on the first sweep after its end for one
 *   placed or running (server/jobs/args-end.js), since a node may still be running it. A job still queued was never
 *   sent: it ends cancelled now (server/jobs/store.js cancelQueuedOf()), so it is never sent after the person is gone,
 *   and its arguments go with the ended ones.
 * - the races they started (run_races.requester, server/races/): the race holds their prompt, so the export carries
 *   it and deletion removes the race; its child jobs are their jobs above.
 *
 * Telemetry samples that name a person are covered by the SDK itself (telemetry.json, then subject NULL).
 */
const { createAccountData, TOPICS } = require('openvibe-sdk/account-data');
const argsEnd = require('./jobs/args-end');
const jobs = require('./jobs/store');

// A session row whose money is settled, or never had any: the erasure may remove it. Billing settles or releases a
// desktop's hold from its row (billing_state quoted or held), so such a row stays until it has.
const SETTLED = "(billing_state IS NULL OR billing_state NOT IN ('quoted', 'held'))";

const TABLES = [
    { table: 'run_actor_profiles', subject: 'owner', value: usr => `user:${usr}`, file: 'saved-sites.json', columns: ['actor_id', 'updated_at'], erase: 'delete' },
    // Before run_sessions: their rows also go with the session (ON DELETE CASCADE, migrations/0049), and erasing them
    // first is what counts them in the completion record.
    { table: 'run_session_snapshots', subject: 'owner', value: usr => `user:${usr}`, file: 'snapshots.json', order: 'created_at',
        columns: ['id', 'session_id', 'kind', 'template', 'actor_id', 'width', 'height', 'ttl_s', 'idle_s', 'requirements', 'task_origins', 'machine_asked', 'compute_pool', 'machine_id', 'desk', 'profile_updated_at', 'timeline_last_id', 'created_at'] },
    // Erased in extraErase below, the rows Billing has settled only; the table map only exports them.
    {
        table: 'run_sessions', subject: 'owner', value: (usr) => `user:${usr}`, file: 'sessions.json', order: 'created_at',
        erase: { keep: 'a desktop whose money Billing has not settled: removed by extraErase once it has' },
        columns: ['id', 'via', 'kind', 'state', 'width', 'height', 'ttl_s', 'idle_s', 'machine_asked', 'requirements', 'machine', 'created_at', 'started_at', 'last_used_at', 'ended_at', 'end_reason', 'end_detail', 'metered_minutes', 'updated_at'],
    },
    { table: 'run_session_control_guests', subject: 'subject', file: 'shared-session-controls.json', order: 'created_at', columns: ['session_id', 'created_at'] },
    // Whose machines run their work (12-13): official only, or community machines too. Exported, and erased with the account.
    { table: 'run_placement_choices', subject: 'subject', file: 'machine-choice.json', columns: ['community', 'updated_at'], erase: 'delete' },
    // Contributor terms (plan new 339): the person's explicit machine scope, hours, price, audience and verification flags.
    { table: 'run_contributor_choices', subject: 'subject', file: 'contributor-terms.json', order: 'updated_at', columns: ['enabled', 'terms', 'updated_at'], erase: 'delete' },
    // Placement A1's learned counts: plain weights per option key and step kind, never text. Exported and erased with
    // the person.
    { table: 'placement_outcomes', subject: 'person_id', file: 'placement-outcomes.json', order: 'updated_at' },
    // The races they started (server/races/): the prompt is what they sent, kept here beside the child jobs that carry
    // it in their args, so it leaves with them as those args do (server/jobs/args-end.js). The sides are left out of
    // the export: an unjudged race's entrants are blind, even to its starter.
    {
        table: 'run_races', subject: 'requester', value: (usr) => `user:${usr}`, file: 'races.json', order: 'created_at',
        columns: ['id', 'project_id', 'kind', 'prompt', 'budget', 'judgement', 'judged_at', 'created_at', 'updated_at'], erase: 'delete',
    },
    // The jobs are handled by the service itself (the requester is tombstoned, not deleted), so they are not in the
    // table map; they are listed as covered in the test's guard.
];

/** The jobs the person submitted: their own work, with its result. */
async function extraExport(db, subject) {
    const jobs = await db.many(`SELECT id, project_id, class, state, provider, region, job, args_ended, result, ttl_ms, created_at, updated_at, started_ms, finished_ms, wall_ms, usage_read, error_code
        FROM run_jobs WHERE requester = $1 ORDER BY created_at DESC LIMIT 5000`, [`user:${subject}`]);
    return jobs.length ? [{ name: 'jobs.json', content: jobs }] : [];
}

/**
 * The person's sessions whose money is settled go (`sessions` false: the caller erases them itself). Then their jobs:
 * the queued ones end cancelled, every ended one loses its arguments, and the requester of each becomes a tombstone.
 */
async function extraErase(t, subjects, counts, { sessions = true, now = Date.now() } = {}) {
    const forms = subjects.map((s) => `user:${s}`);
    if (sessions) {
        // The table map counted every session as kept (its erase is `keep`); what goes here is no longer kept.
        const gone = await t.exec(`DELETE FROM run_sessions WHERE owner = ANY($1::text[]) AND ${SETTLED}`, [forms]);
        counts.add(counts.erased, 'run_sessions', gone);
        const kept = (counts.retained.run_sessions || 0) - gone;
        if (kept > 0) counts.retained.run_sessions = kept; else delete counts.retained.run_sessions;
    }
    counts.add(counts.retained, 'run_jobs_cancelled', await jobs.cancelQueuedOf(t, forms, now));
    counts.add(counts.erased, 'run_job_args', await argsEnd.eraseOf(t, forms));
    counts.add(counts.retained, 'run_jobs_tombstoned', await t.exec(`UPDATE run_jobs SET requester = 'user:deleted' WHERE requester = ANY($1::text[])`, [forms]));
}

// keep: tables this instance leaves alone (scoped deletion's `all` erases the sessions it may erase itself, and keeps
// the ones whose desk Bot may still hold or whose money is not settled).
function create({ db, log = console, keep = [] } = {}) {
    const sessions = !keep.includes('run_sessions');
    return createAccountData({
        db, service: 'run', tables: TABLES.filter((e) => !keep.includes(e.table)), extraExport, log,
        extraErase: (t, subjects, counts) => extraErase(t, subjects, counts, { sessions }),
    });
}

module.exports = { create, TABLES, TOPICS, SETTLED, extraExport, extraErase };
