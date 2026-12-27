'use strict';
/**
 * Account export and deletion → Run (ADR-033; openvibe-sdk/account-data).
 *
 * Run keeps two things about a person:
 *
 * - their open browser sessions (run_sessions, server/sessions/), keyed `owner = user:usr_…`. The export carries each
 *   session's settings and timing, never its ticket or stream secret; deletion removes them.
 * - the sessions where they were explicitly granted controls (run_session_control_guests); deletion removes those grants.
 * - the jobs they submitted (run_jobs.requester = `user:usr_…`). The export carries the job, its result and its
 *   timings; the placement counts learned about their jobs (placement_outcomes) leave with them too; the row itself stays, because it is the project's record of the work and of what it cost, but the
 *   requester becomes `user:deleted`, so the job no longer leads to a person, and its arguments (what the person sent:
 *   a prompt, a clip) are removed: now for a job that has ended, on the first sweep after its end for one that has not
 *   (server/jobs/args-end.js), since a node may still be running it.
 * - the races they started (run_races.requester, server/races/): the race holds their prompt, so the export carries
 *   it and deletion removes the race; its child jobs are their jobs above.
 *
 * - the creation workflows they sent that passed review (run_workflow_submissions): exported, and removed on deletion.
 *
 * Telemetry samples that name a person are covered by the SDK itself (telemetry.json, then subject NULL).
 */
const { createAccountData, TOPICS } = require('openvibe-sdk/account-data');
const argsEnd = require('./jobs/args-end');

const TABLES = [
    { table: 'run_actor_profiles', subject: 'owner', value: usr => `user:${usr}`, file: 'saved-sites.json', columns: ['actor_id', 'updated_at'], erase: 'delete' },
    // Before run_sessions: their rows also go with the session (ON DELETE CASCADE, migrations/0049), and erasing them
    // first is what counts them in the completion record.
    { table: 'run_session_snapshots', subject: 'owner', value: usr => `user:${usr}`, file: 'snapshots.json', order: 'created_at',
        columns: ['id', 'session_id', 'kind', 'template', 'actor_id', 'width', 'height', 'ttl_s', 'idle_s', 'requirements', 'task_origins', 'machine_asked', 'compute_pool', 'machine_id', 'desk', 'profile_updated_at', 'timeline_last_id', 'created_at'] },
    {
        table: 'run_sessions', subject: 'owner', value: (usr) => `user:${usr}`, file: 'sessions.json', order: 'created_at',
        columns: ['id', 'via', 'kind', 'state', 'width', 'height', 'ttl_s', 'idle_s', 'machine_asked', 'requirements', 'machine', 'created_at', 'started_at', 'last_used_at', 'ended_at', 'end_reason', 'end_detail', 'metered_minutes', 'updated_at'],
    },
    { table: 'run_session_control_guests', subject: 'subject', file: 'shared-session-controls.json', order: 'created_at', columns: ['session_id', 'created_at'] },
    // Whose machines run their work (12-13): official only, or community machines too. Exported, and erased with the account.
    { table: 'run_placement_choices', subject: 'subject', file: 'machine-choice.json', columns: ['community', 'updated_at'], erase: 'delete' },
    // A person's own creation workflows that passed review (plan new 337): their play, blueprint and destination.
    // Exported, and erased with the account.
    { table: 'run_workflow_submissions', subject: 'subject', file: 'workflows.json', order: 'created_at', columns: ['project_id', 'play_id', 'play_version', 'documents', 'created_at'], erase: 'delete' },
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

/** The person's jobs: their ended ones lose their arguments, then the requester of each becomes a tombstone. */
async function extraErase(t, subjects, counts) {
    const forms = subjects.map((s) => `user:${s}`);
    counts.add(counts.erased, 'run_job_args', await argsEnd.eraseOf(t, forms));
    counts.add(counts.retained, 'run_jobs_tombstoned', await t.exec(`UPDATE run_jobs SET requester = 'user:deleted' WHERE requester = ANY($1::text[])`, [forms]));
}

// keep: tables this instance leaves alone (scoped deletion's `all` erases the sessions it may erase itself, and keeps
// the ones whose desk Bot may still hold).
function create({ db, log = console, keep = [] } = {}) {
    return createAccountData({ db, service: 'run', tables: TABLES.filter((e) => !keep.includes(e.table)), extraExport, extraErase, log });
}

module.exports = { create, TABLES, TOPICS, extraExport, extraErase };
