'use strict';
/**
 * Account export and deletion → Run (ADR-033; openvibe-sdk/account-data).
 *
 * Run keeps two things about a person:
 *
 * - their browser sessions and desktops (run_sessions, server/sessions/), keyed `owner = user:usr_…`. The export
 *   carries each session's settings and timing, never its ticket or stream secret. Deletion ends every open one first,
 *   as Stop does, without saving its sign-ins (server/sessions/service.js endOpenOf()): nothing is placed, started,
 *   extended, metered or saved for the person after the erasure. Then the rows go, except one Run still has to finish:
 *   a desktop whose money Billing has not settled yet (billing_state quoted or held, SETTLED below: settleDue charges
 *   the minutes used and gives the hold back from that row, server/sessions/billing.js), one whose settle Billing's
 *   answer left unresolved (its receipt is the money record an operator reconciles from, so no erasure or sweep removes
 *   it), or a desk Bot may still hold (desk_cleanup_after: the cleanup lane closes it). Such a row is counted as
 *   retained and keeps only what that work needs: its timeline, fill requests and shares go, what it said about the
 *   person's task is cleared, and erased_at is set. Once its desk is closed and its hold no longer needs asking again
 *   for the person (any state but quoted), its owner becomes `user:deleted` too, so a row kept only for its money
 *   (held while Billing is unreachable, or unresolved) leads to no one; sweepErased() removes it once its money and
 *   its desk are done, and never an unresolved one. Scoped deletion's `all` ends and erases
 *   them itself by the same rule (server/sessions/deletion.js).
 * - the sessions where they were explicitly granted controls (run_session_control_guests); deletion removes those grants,
 *   hands the controls they hold there back to the owner, and removes the lines of those sessions' timelines that name
 *   them (run_session_actions.actor_subject); a reply or a control request of theirs that comes after writes none.
 * - the jobs they submitted (run_jobs.requester = `user:usr_…`). The export carries the job, its result and its
 *   timings; the placement counts learned about their jobs (placement_outcomes) leave with them too; the row itself stays, because it is the project's record of the work and of what it cost, but the
 *   requester becomes `user:deleted`, so the job no longer leads to a person, and its arguments (what the person sent:
 *   a prompt, a clip, an input ref) are removed: now for a job that has ended, on the first sweep after its end for one
 *   placed or running (server/jobs/args-end.js), since a node may still be running it. A job still queued was never
 *   sent: it ends cancelled now (server/jobs/store.js cancelQueuedOf()), so it is never sent after the person is gone,
 *   and its arguments go with the ended ones; its run.job.cancelled (and the person's agent step) is written in the
 *   same transaction and its stream told once it committed, as the cancel route does. A job submitted for the person
 *   under a delegation Run cached before the erasure, and a session opened for them with a sign-in they had before it,
 *   are refused for two hours after it (server/jobs/erased-subjects.js).
 * - the races they started (run_races.requester, server/races/): the race holds their prompt, so the export carries
 *   it and deletion removes the race; its child jobs are their jobs above.
 *
 * - the creation workflows they sent that passed review (run_workflow_submissions): exported, and removed on deletion.
 *
 * Telemetry samples that name a person are covered by the SDK itself (telemetry.json, then subject NULL).
 */
const { createAccountData, TOPICS } = require('openvibe-sdk/account-data');
const argsEnd = require('./jobs/args-end');
const jobs = require('./jobs/store');
const erasedSubjects = require('./jobs/erased-subjects');
const { endOpenOf, handBackOf } = require('./sessions/service');

// A session row whose money is settled, or never had any: the erasure may remove it. Billing settles or releases a
// desktop's hold from its row (billing_state quoted or held), so such a row stays until it has; an unresolved one
// (server/sessions/billing.js unresolved()) holds Billing's answer for a person at OpenVibe to look at, and stays.
const SETTLED = "(billing_state IS NULL OR billing_state NOT IN ('quoted', 'held', 'unresolved'))";
// A kept row that needs its owner no more: its desk is closed (the cleanup lane names the owner to Bot) and its hold is
// not one to ask Billing for again (a quoted row's ask names the person, holdBody()). Settling or releasing a held one
// goes by its hold id alone.
const OWNERLESS = "state = 'ended' AND desk_cleanup_after IS NULL AND billing_state IS DISTINCT FROM 'quoted'";
const TOMBSTONE = 'user:deleted';

const TABLES = [
    { table: 'run_actor_profiles', subject: 'owner', value: usr => `user:${usr}`, file: 'saved-sites.json', columns: ['actor_id', 'updated_at'], erase: 'delete' },
    // Before run_sessions: their rows also go with the session (ON DELETE CASCADE, migrations/0049), and erasing them
    // first is what counts them in the completion record.
    { table: 'run_session_snapshots', subject: 'owner', value: usr => `user:${usr}`, file: 'snapshots.json', order: 'created_at',
        columns: ['id', 'session_id', 'kind', 'template', 'actor_id', 'width', 'height', 'ttl_s', 'idle_s', 'requirements', 'task_origins', 'machine_asked', 'compute_pool', 'machine_id', 'desk', 'profile_updated_at', 'timeline_last_id', 'created_at'] },
    // Ended and erased in extraErase below; the table map only exports them.
    {
        table: 'run_sessions', subject: 'owner', value: (usr) => `user:${usr}`, file: 'sessions.json', order: 'created_at',
        erase: { keep: 'a desktop whose money Billing has not settled, or whose desk Bot may hold: removed by sweepErased once done; one Billing left unresolved stays, owned by no one' },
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

/**
 * The jobs the person submitted: their own work, with its result. And the timeline lines that name them (each command
 * they sent and each lease they held, on their own sessions or as a guest on another's): what the erasure removes
 * with them, they are given first.
 */
async function extraExport(db, subject) {
    const jobs = await db.many(`SELECT id, project_id, class, state, provider, region, job, args_ended, result, ttl_ms, created_at, updated_at, started_ms, finished_ms, wall_ms, usage_read, error_code
        FROM run_jobs WHERE requester = $1 ORDER BY created_at DESC LIMIT 5000`, [`user:${subject}`]);
    const lines = await db.many(`SELECT session_id, command_id, kind, action, result, code, created_at
        FROM run_session_actions WHERE actor_kind = 'person' AND actor_subject = $1 ORDER BY id DESC LIMIT 5000`, [subject]);
    return [...(jobs.length ? [{ name: 'jobs.json', content: jobs }] : []), ...(lines.length ? [{ name: 'session-actions.json', content: lines }] : [])];
}

// A session row the erasure may remove: ended, its desk no longer on Bot's machine and its money settled (or none).
const ERASABLE = `state = 'ended' AND desk_cleanup_after IS NULL AND ${SETTLED}`;
// What a kept row said about the person beyond what settling its money and closing its desk need.
const CLEARED = "task_origins = NULL, control_lease = NULL, task_id = NULL, idempotency_key = NULL, requirements = NULL, compute_decision = NULL, reasons = '[]'::jsonb, actor_id = NULL, machine_asked = NULL, egress_label = NULL, restore_profile_digest = NULL";

/**
 * The person's sessions end, and go unless their money or their desk is still to be done (`account` false: scoped
 * deletion's `all`, which ends and erases them itself). Then their jobs: the queued ones end cancelled with their
 * event, every ended one loses its arguments, and the requester of each becomes a tombstone.
 */
async function extraErase(t, subjects, counts, { account = true, now = Date.now(), events = null, stream = null, outbox = null } = {}) {
    const forms = subjects.map((s) => `user:${s}`);
    if (account) {
        // Before the person's jobs are read: a submit under a cached delegation either committed already, or waits
        // for this transaction and is then refused (server/jobs/erased-subjects.js).
        await erasedSubjects.lock(t, forms);
        await erasedSubjects.mark(t, forms, now);
        // A save of the person's sign-ins that held the mark's lock before this erasure took it (server/sessions/
        // profiles.js lock()) has committed by now, possibly into a row the table map's delete could not see yet: it
        // goes too. After the mark no save writes one.
        counts.add(counts.erased, 'run_actor_profiles', await t.exec('DELETE FROM run_actor_profiles WHERE owner = ANY($1::text[])', [forms]));
        // The same for a snapshot captured under the lock before this erasure took it (server/sessions/service.js
        // takeSnapshot()): one of a session the erasure keeps would otherwise outlive it, naming the person.
        counts.add(counts.erased, 'run_session_snapshots', await t.exec('DELETE FROM run_session_snapshots WHERE owner = ANY($1::text[])', [forms]));
        await endOpenOf(t, forms, now, { outbox });
        // The table map counted every session as kept (its erase is `keep`); what goes here is no longer kept.
        const gone = await t.exec(`DELETE FROM run_sessions WHERE owner = ANY($1::text[]) AND ${ERASABLE}`, [forms]);
        counts.add(counts.erased, 'run_sessions', gone);
        const kept = (await t.many('SELECT id FROM run_sessions WHERE owner = ANY($1::text[])', [forms])).map((r) => r.id);
        if (kept.length) counts.retained.run_sessions = kept.length; else delete counts.retained.run_sessions;
        if (kept.length) {
            counts.add(counts.erased, 'run_session_actions', await t.exec('DELETE FROM run_session_actions WHERE session_id = ANY($1::text[])', [kept]));
            counts.add(counts.erased, 'run_session_fill_requests', await t.exec('DELETE FROM run_session_fill_requests WHERE session_id = ANY($1::text[])', [kept]));
            counts.add(counts.erased, 'run_session_control_guests', await t.exec('DELETE FROM run_session_control_guests WHERE session_id = ANY($1::text[])', [kept]));
            await t.exec(`UPDATE run_sessions SET erased_at = $2, ${CLEARED} WHERE id = ANY($1::text[])`, [kept, now]);
            await t.exec(`UPDATE run_sessions SET owner = $2 WHERE id = ANY($1::text[]) AND ${OWNERLESS}`, [kept, TOMBSTONE]);
        }
    }
    // As a guest on someone else's session (run_session_control_guests, whose grants the table map erases), the person
    // is named in its timeline: each command they sent and each lease they held (server/sessions/service.js logAction(),
    // persistLease()) carries their bare usr_ id. Those rows go with them, here and in scoped deletion's `all`; the
    // owner's own rows stay. A fill request never names a person: only an AI holder asks for one (createFillRequest()).
    // The controls they hold there go back to its owner first (the session row's lease names its holder), as scoped
    // deletion's `view` takes them back; that change's line names the owner.
    await handBackOf(t, subjects, now, { outbox });
    counts.add(counts.erased, 'run_session_actions', await t.exec('DELETE FROM run_session_actions WHERE actor_subject = ANY($1::text[])', [subjects]));
    const cancelled = await jobs.cancelQueuedOf(t, forms, now);
    // run.job.cancelled for each, with the person's agent step, while the row still names them (the contract's
    // requester is a person): an event exists if and only if its change committed (server/jobs/events.js).
    if (events) for (const row of cancelled) await events.cancelled(t, row);
    if (stream && cancelled.length) t.afterCommit(() => { for (const row of cancelled) stream.state(row.id, row.state, now); });
    counts.add(counts.retained, 'run_jobs_cancelled', cancelled.length);
    counts.add(counts.erased, 'run_job_args', await argsEnd.eraseOf(t, forms));
    counts.add(counts.retained, 'run_jobs_tombstoned', await t.exec(`UPDATE run_jobs SET requester = 'user:deleted' WHERE requester = ANY($1::text[])`, [forms]));
}

/**
 * The deleted accounts' sweep (server/jobs/args-end.js start()): a session row an erasure kept goes once Billing has
 * settled or released its money and its desk is closed (or given up on: an operator closes it from Bot); one still
 * waiting for Billing, or unresolved there, stays for its money and loses its owner once it needs it no more
 * (OWNERLESS); and the erased-account marks older than two hours go. → { sessions, owners, marks }
 */
async function sweepErased(db, { now = Date.now() } = {}) {
    const sessions = await db.exec(`DELETE FROM run_sessions WHERE erased_at IS NOT NULL AND ${ERASABLE}`);
    const owners = await db.exec(`UPDATE run_sessions SET owner = $1 WHERE erased_at IS NOT NULL AND owner <> $1 AND ${OWNERLESS}`, [TOMBSTONE]);
    const marks = await erasedSubjects.prune(db, now);
    return { sessions, owners, marks };
}

// keep: tables this instance leaves alone (scoped deletion's `all` ends and erases the sessions itself, and keeps the
// ones whose desk Bot may still hold or whose money is not settled). events, stream, outbox: the app's (server/app.js),
// for the events and the stream end of what the erasure ends.
function create({ db, log = console, keep = [], events = null, stream = null, outbox = null, now = () => Date.now() } = {}) {
    const account = !keep.includes('run_sessions');
    return createAccountData({
        db, service: 'run', tables: TABLES.filter((e) => !keep.includes(e.table)), extraExport, log,
        extraErase: (t, subjects, counts) => extraErase(t, subjects, counts, { account, now: now(), events, stream, outbox }),
    });
}

module.exports = { create, TABLES, TOPICS, SETTLED, ERASABLE, CLEARED, extraExport, extraErase, sweepErased };
