'use strict';
/**
 * ADR-033: Run's part of an account export and deletion. A person's open browser sessions are exported (their
 * settings and timing, never a ticket) and deleted; someone else's stay. A desktop whose money Billing has not settled
 * yet (quoted or held) stays, so its minutes are still charged and its hold given back; a settled one goes. The guard fails when a new table with a
 * person column is neither covered nor exempted with a reason.
 *
 * The consumer's route is checked too: POST /internal/events answers the delivery (a bad signature is refused),
 * so a route that never answers is caught here and not in production.
 */
const assert = require('assert');
const { uncovered } = require('openvibe-sdk/account-data');
const { testDb } = require('./helpers/db');
const { boot } = require('./helpers/app');
const { TABLES, create } = require('../server/account-data');

const A = 'usr_01JZ0000000000000000000AAA';
const B = 'usr_01JZ0000000000000000000BBB';

(async () => {
    const d = await testDb();
    try {
        const accountData = create({ db: d.db });
        const missing = await uncovered(d.db, { tables: [...TABLES, { table: 'run_jobs', handles: ['requester'] }], exempt: { config_snapshots: 'Owner configuration revision audit; service settings and encrypted credentials are retained independently of the operator account', account_data_events: 'the ledger of requests itself: which export and deletion Run applied', 'run_checks_installations.account_id': 'the numeric GitHub id of an account the checks App is installed on, kept only for the operator-configured owners (RUN_CHECKS_OWNERS); never an OpenVibe person', event_waits: 'a job start wait (server/jobs/start-waits.js): owner is run:<project>, ref the job id, line names only the job; the person is the job row\'s requester, tombstoned with run_jobs', run_erased_subjects: 'written by the erasure itself: the deleted account\'s id for one hour, so a job submitted under a cached delegation is refused (server/jobs/erased-subjects.js); the deleted accounts\' sweep removes it' } });
        assert.deepStrictEqual(missing, [], `a table with a person column is neither covered nor exempted: ${missing.join(', ')}`);

        for (const [subject, name, jobId] of [[A, 'ada', 'job_01JZ0000000000000000000ADA'], [B, 'bo', 'job_01JZ0000000000000000000BQB']]) {
            await d.db.exec(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at)
                VALUES ($1, $2, 'browser', 'ended', 1280, 720, 900, 60, 'digest', 1, 1)`, [`ses_${name}`, `user:${subject}`]);
            await d.db.exec(`INSERT INTO run_jobs (id, project_id, requester, idempotency_key, class, job, ttl_ms, state, created_at, updated_at)
                VALUES ($1, 'proj_1', $2, $3, 'browser', '{}', 1000, 'succeeded', 1, 1)`, [jobId, `user:${subject}`, `idem-${name}`]);
            await d.db.exec(`INSERT INTO placement_outcomes (person_id, option_key, step_kind, ok_w, n_w, updated_at)
                VALUES ($1, $2, 'browser', 1, 1, now())`, [subject, `off_${name}`]);
            await d.db.exec(`INSERT INTO run_contributor_choices (subject, enabled, terms, updated_at)
                VALUES ($1, false, $2::jsonb, 1)`, [subject, JSON.stringify({ marker: name, machines: [] })]);
        }
        for (const [subject, sessId, snapId] of [[A, 'ses_ada', 'snap_ada'], [B, 'ses_bo', 'snap_bo']]) {
            await d.db.exec(`INSERT INTO run_session_snapshots (id, session_id, owner, kind, template, width, height, ttl_s, idle_s, created_at)
                VALUES ($1, $2, $3, 'browser', 'browser', 1280, 720, 900, 60, 1)`, [snapId, sessId, `user:${subject}`]);
        }
        // Ada's desktops: one Billing still has to settle (held), one whose hold was never confirmed (quoted), one settled.
        for (const [name, state] of [['held', 'held'], ['quoted', 'quoted'], ['paid', 'settled']]) {
            await d.db.exec(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, billing_state)
                VALUES ($1, $2, 'desktop', 'ended', 1280, 720, 900, 60, 'digest', 2, 2, $3)`, [`ses_ada_${name}`, `user:${A}`, state]);
        }
        const part = await accountData.exportPart(A);
        const file = part.files.find((f) => f.name === 'sessions.json');
        assert.ok(file, 'sessions.json is in the part');
        assert.deepStrictEqual(file.content.map((r) => r.id).sort(), ['ses_ada', 'ses_ada_held', 'ses_ada_paid', 'ses_ada_quoted']);
        const contributor = part.files.find((f) => f.name === 'contributor-terms.json');
        assert.ok(contributor, 'contributor-terms.json is in the part');
        assert.strictEqual(contributor.content.length, 1);
        const terms = typeof contributor.content[0].terms === 'string' ? JSON.parse(contributor.content[0].terms) : contributor.content[0].terms;
        assert.strictEqual(terms.marker, 'ada', 'only their own contributor terms');
        const jobs = part.files.find((f) => f.name === 'jobs.json');
        assert.ok(jobs, 'jobs.json is in the part');
        assert.deepStrictEqual(jobs.content.map((j) => j.id), ['job_01JZ0000000000000000000ADA'], 'only their own job');
        const learned = part.files.find((f) => f.name === 'placement-outcomes.json');
        assert.ok(learned, 'placement-outcomes.json is in the part');
        assert.deepStrictEqual(learned.content.map((r) => r.option_key), ['off_ada'], 'only their own placement counts');
        const snaps = part.files.find((f) => f.name === 'snapshots.json');
        assert.ok(snaps, 'snapshots.json is in the part');
        assert.deepStrictEqual(snaps.content.map((r) => r.id), ['snap_ada'], 'only their own snapshots are exported');

        const counts = await accountData.erase([A]);
        assert.strictEqual(counts.erased.run_sessions, 2, `the session and the settled desktop: ${JSON.stringify(counts)}`);
        assert.strictEqual(counts.retained.run_sessions, 2, 'the two desktops Billing has not settled are kept');
        assert.strictEqual(counts.erased.run_session_snapshots, 1, 'their snapshots are erased with the account');
        assert.strictEqual(Number(await d.db.value('SELECT count(*) FROM run_session_snapshots WHERE owner = $1', [`user:${B}`])), 1, "Bo's snapshots stay");
        assert.strictEqual(counts.erased.run_contributor_choices, 1, 'contributor terms are erased with the account');
        // What Billing still settles from stays, its money as it was. The held one is settled or released by its hold id
        // alone, so it leads to no one any more; the quoted one's hold ask still names the person (holdBody()).
        assert.deepStrictEqual((await d.db.many("SELECT id, owner, billing_state FROM run_sessions WHERE id LIKE 'ses_ada%' ORDER BY id")).map((r) => [r.id, r.owner, r.billing_state]),
            [['ses_ada_held', 'user:deleted', 'held'], ['ses_ada_quoted', `user:${A}`, 'quoted']], 'what Billing still settles from stays, as it was');
        const left = (await d.db.many("SELECT owner FROM run_sessions WHERE id NOT LIKE 'ses_ada%'")).map((r) => r.owner);
        assert.deepStrictEqual(left, [`user:${B}`], 'and Bo\'s session');
        assert.strictEqual(await d.db.value('SELECT requester FROM run_jobs WHERE id = $1', ['job_01JZ0000000000000000000ADA']), 'user:deleted', 'the job stays, without its requester');
        assert.strictEqual(await d.db.value('SELECT requester FROM run_jobs WHERE id = $1', ['job_01JZ0000000000000000000BQB']), `user:${B}`, 'Bo\'s job is untouched');
        assert.strictEqual(counts.retained.run_jobs_tombstoned, 1);
        assert.strictEqual(Number(await d.db.value('SELECT count(*) FROM placement_outcomes WHERE person_id = $1', [A])), 0, 'Ada\'s placement counts are erased');
        assert.strictEqual(Number(await d.db.value('SELECT count(*) FROM placement_outcomes WHERE person_id = $1', [B])), 1, 'Bo\'s stay');
        assert.strictEqual(Number(await d.db.value('SELECT count(*) FROM run_contributor_choices WHERE subject = $1', [A])), 0, 'Ada\'s contributor terms are erased');
        assert.strictEqual(Number(await d.db.value('SELECT count(*) FROM run_contributor_choices WHERE subject = $1', [B])), 1, 'Bo\'s contributor terms stay');

        // The route answers: an unsigned delivery is refused (401), not lost (404) and not accepted.
        const t = await boot({ db: d.db, env: { RUN_EVENTS_SECRET: 's'.repeat(40) }, appOpts: { accountData } });
        const r = await t.call('POST', '/internal/events', { body: {}, token: null });
        assert.strictEqual(r.status, 401, `the consumer refuses an unsigned delivery: ${r.text}`);
        await t.close();
        console.log('  ✓ export, erase, the guard and the route');
    } finally { await d.close(); }
})();
