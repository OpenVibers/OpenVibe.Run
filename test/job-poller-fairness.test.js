'use strict';
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { testDb } = require('./helpers/db');
const { check, done } = require('./helpers/app');
const store = require('../server/jobs/store');
const { createPoller } = require('../server/jobs/poller');
const { createJobStream } = require('../server/jobs/stream');

(async () => {
    const t = await testDb();
    const at = Date.now();
    const node = `dev_${ids.ulid()}`;
    const config = { dispatch: { maxPerTick: 2, pollMs: 1000, unknownPolls: 2 }, stream: { ringBytes: 1024 * 1024, maxPerJob: 4 } };
    async function rows(state, count = 5, cancel = false) {
        await t.db.query('DELETE FROM run_jobs');
        const out = [];
        for (let i = 0; i < count; i++) {
            const minted = await store.mint(t.db, {
                class: 'function', args: {}, artifact: { name: 'test', version: '1.0.0' },
                limits: { wall_ms: 30_000, cpu_ms: 30_000, mem_bytes: 268_435_456 },
            }, { projectId: ids.newId('project'), requester: 'svc:test', idempotencyKey: `fair:${i}`, now: at });
            const row = minted.row;
            if (state !== 'queued') await store.mirror(t.db, row.id, { state, node_id: node, started_ms: at }, at);
            if (cancel) await store.cancel(t.db, row.id, row.project_id, at);
            out.push(await store.get(t.db, row.id));
        }
        return out.sort((a, b) => a.id.localeCompare(b.id));
    }
    function fixture({ missing = false } = {}) {
        const seen = { placed: [], mirrored: [], cancelled: [], output: [] };
        const stream = createJobStream({ config });
        const bot = {
            enabled: true,
            state: async (id) => {
                seen.mirrored.push(id);
                if (missing) return null;
                const row = await store.get(t.db, id);
                return { job: { id, class: row.class, project_id: row.project_id, state: row.state, node_id: node, started_ms: at },
                    stdout: { text: `${id}\n`, first_seq: 1, last_seq: 1 } };
            },
            cancel: async (id) => { seen.cancelled.push(id); return { sent: true }; },
        };
        const poller = createPoller({ config, db: t.db, store, stream, bot, now: () => at,
            placement: { choose: async (row) => { seen.placed.push(row.id); return null; } },
            events: { started: async () => {}, ofState: async () => {} },
            log: { warn() {}, error() {} },
        });
        return { poller, stream, seen };
    }
    async function tick(f) {
        const before = [f.seen.placed.length, f.seen.mirrored.length];
        await f.poller.tick();
        assert.equal(f.poller.status().errors, 0, f.poller.status().last_error);
        assert.ok(f.seen.placed.length - before[0] <= 2);
        assert.ok(f.seen.mirrored.length - before[1] <= 2);
    }
    try {
        await check('queued jobs beyond the first batch get placement attempts, including timestamp ties', async () => {
            const jobs = await rows('queued');
            const f = fixture();
            for (let i = 0; i < 4; i++) await tick(f);
            assert.deepEqual([...new Set(f.seen.placed)].sort(), jobs.map((r) => r.id).sort());
            assert.equal(f.seen.placed.filter((id) => id === jobs[0].id).length, 2);
            f.stream.close();
        });

        await check('active pages retain stdout cursors and cancellation delivery across rotations', async () => {
            const jobs = await rows('running', 5, true);
            const f = fixture();
            for (const row of jobs) f.stream.subscribe(row.id, { onEvent: (e) => { if (e.type === 'output') f.seen.output.push(e); } });
            for (let i = 0; i < 6; i++) await tick(f);
            assert.equal(new Set(f.seen.mirrored).size, 5);
            assert.equal(f.seen.output.length, 5, 'each unchanged stdout ring is delivered once');
            assert.equal(f.seen.cancelled.length, 5, 'each cancel is sent once');
            assert.equal(f.poller.status().stdout_cursors, 5);
            // Another component can end/delete jobs between polls; remembered pages must then be reclaimed.
            for (const row of jobs) await store.settle(t.db, row.id, { state: 'cancelled', at });
            await tick(f);
            assert.equal(f.poller.status().stdout_cursors, 0);
            assert.equal(f.poller.status().cancel_pending, 0);
            f.stream.close();
        });

        await check('404 counts survive other pages and every unknown job reaches its terminal state', async () => {
            const jobs = await rows('running');
            const f = fixture({ missing: true });
            for (let i = 0; i < 6; i++) await tick(f);
            for (const row of jobs) assert.equal((await store.get(t.db, row.id)).state, 'failed');
            assert.equal(f.poller.status().unknown_jobs, 0);
            f.stream.close();
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exitCode = 1; });
