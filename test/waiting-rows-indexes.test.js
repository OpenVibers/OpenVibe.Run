'use strict';
// The outbox and the scheduler look for the few rows that still wait: from an index that holds only those, not by reading
// every finished row (12-28: 19 of production's 263 hours of database time went into the outbox alone).
const assert = require('node:assert/strict');
const { createDb } = require('openvibe-sdk/db');
const { MIGRATIONS } = require('../server/db');
const { check, done } = require('./helpers/app');

(async () => {
    const quiet = { log() {}, info() {}, warn() {}, error() {} };
    const db = createDb({ pglite: true, service: 'run-test', log: quiet });
    const plan = async (sql) => JSON.stringify((await db.many(`EXPLAIN ${sql}`)).map((r) => Object.values(r)[0]));
    try {
        await db.migrate({ dir: MIGRATIONS, log: quiet });
        await db.query(`INSERT INTO run_events_outbox (event_id, envelope, created_at, sent_at)
            SELECT 'evt_' || n, jsonb_build_object('n', n, 'pad', repeat('x', 200)), n, CASE WHEN n % 1000 = 0 THEN NULL ELSE n END FROM generate_series(1, 6000) n`);
        await db.query(`INSERT INTO run_jobs (id, project_id, requester, idempotency_key, class, job, ttl_ms, state, created_at, updated_at)
            SELECT 'job_' || lpad(n::text, 26, '0'), 'prj_1', 'user:u', 'k' || n, 'code', '{}', 1000, CASE WHEN n % 1000 = 0 THEN 'running' ELSE 'succeeded' END, n, n FROM generate_series(1, 6000) n`);
        await db.query('ANALYZE run_events_outbox');
        await db.query('ANALYZE run_jobs');

        await check('the outbox claims waiting events from an index of the waiting ones', async () => {
            const p = await plan('SELECT id FROM run_events_outbox WHERE sent_at IS NULL AND rejected_at IS NULL AND next_attempt_at <= 5 ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED');
            assert.ok(p.includes('run_events_outbox_waiting') && !p.includes('Seq Scan'), p);
        });
        await check('what is placed, running or queued comes from an index of the unfinished jobs', async () => {
            const asked = ["SELECT node_id, class FROM run_jobs WHERE state IN ('placed', 'running') AND node_id IS NOT NULL",
                "SELECT count(*) FROM run_jobs WHERE state IN ('placed','running')", "SELECT count(*) FROM run_jobs WHERE state = 'queued'"];
            // Placement's own two: who is placed (once a tick) and one machine's taken slots (right before a send).
            const { ACTIVE, TAKEN } = require('../server/dispatch/placement');
            asked.push(ACTIVE, TAKEN.replace(/\$(\d)/g, (_, n) => ["'dev_x'", "'code'", '0', "'job_x'"][n - 1]));
            const plans = await Promise.all(asked.map(plan));
            plans.forEach((p, i) => assert.ok(p.includes('run_jobs_unfinished') && !p.includes('Seq Scan'), `${asked[i]}: ${p}`));
        });
    } finally {
        await db.close().catch(() => {});
    }
    done();
})();
