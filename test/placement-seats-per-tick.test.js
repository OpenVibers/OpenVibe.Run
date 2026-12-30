'use strict';
// Who is placed is read once a tick (12-30): withCapacity read every placed and running job once per queued job
// (711,940 reads since mid-November, 27 ms each), so a tick with 200 waiting jobs read the same list 200 times. Now a
// tick reads it once and adds what it places itself, and right before a send the chosen machine alone is read again,
// so neither two jobs of one tick nor two pollers ever fill a machine past its free slots. Real placement, poller and
// store on a migrated database; only Network's offer list and Bot are stubs.
//   node test/placement-seats-per-tick.test.js
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { testDb } = require('./helpers/db');
const { check, done } = require('./helpers/app');
const store = require('../server/jobs/store');
const { createPoller } = require('../server/jobs/poller');
const { createJobStream } = require('../server/jobs/stream');
const { createPlacement } = require('../server/dispatch/placement');

const BIG = `dev_${ids.ulid()}`;
const SMALL = `dev_${ids.ulid()}`;
const LIST = /FROM run_jobs WHERE state IN \('placed', 'running'\) AND node_id IS NOT NULL/;

(async () => {
    const t = await testDb();
    const at = Date.now();
    const config = {
        network: { url: 'http://network.invalid', internalUrl: 'http://network.invalid' }, compute: {},
        dispatch: { maxPerTick: 200, pollMs: 1000, unknownPolls: 2, offersTtlMs: 60_000, timeoutMs: 1000 },
        stream: { ringBytes: 1024 * 1024, maxPerJob: 4 },
    };
    const offer = (node, slots) => ({
        offer_id: `off_${node}`, kind: 'node', node_id: node, region: 'eu', trust: 'first-party', capabilities: ['worker:function'],
        health: { status: 'up', checked_at: new Date(at).toISOString() }, pricing: { model: 'prepaid' },
        // Reported before the tick: every job a tick places counts against these free slots.
        updated_at: new Date(at - 60_000).toISOString(), capacity: { workers: { function: slots } },
    });
    let published = [];
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ offers: published }) });
    // Every read of the whole list and every read of one machine, counted on the one database both pollers share.
    const reads = { list: 0, one: 0 };
    const counted = (handle) => new Proxy(handle, {
        get(target, key) {
            const v = target[key];
            if (typeof v !== 'function') return v;
            if (key === 'tx') return (fn, ...rest) => v.call(target, (tx) => fn(counted(tx)), ...rest);
            if (key !== 'many') return v.bind(target);
            return (sql, params) => {
                if (LIST.test(sql)) reads.list++;
                else if (/job->'seat'->>'node' = \$1/.test(sql)) reads.one++;
                return v.call(target, sql, params);
            };
        },
    });
    const db = counted(t.db);
    const sent = [];
    const cancels = [];
    // reversed: a poller that walks the waiting jobs newest first, as a second Run process whose page cursor is elsewhere.
    function poller({ reversed = false } = {}) {
        const stream = createJobStream({ config });
        const placement = createPlacement({ config, db, fetchImpl, now: () => at, log: { warn() {}, debug() {} }, choices: { allowsCommunity: async () => false } });
        const bot = {
            enabled: true,
            // A send takes a moment, as Bot's HTTP call does: another poller's tick runs in between.
            send: async ({ nodeId, job }) => { await new Promise((r) => setTimeout(r, 2)); sent.push({ node: nodeId, id: job.id }); return { sent: true, job: { state: 'queued' } }; },
            state: async (id) => {
                const row = await store.get(t.db, id);
                return { job: { id, class: row.class, project_id: row.project_id, state: 'running', node_id: row.node_id, started_ms: at }, stdout: { text: '', first_seq: null, last_seq: null } };
            },
            cancel: async (id) => { cancels.push(id); return { sent: true }; },
        };
        const own = reversed ? { ...store, waiting: async (...args) => (await store.waiting(...args)).reverse() } : store;
        const p = createPoller({ config, db, store: own, stream, bot, placement, now: () => at,
            events: { started: async () => {}, ofState: async () => {} }, log: { warn() {}, error() {} } });
        return { p, stream };
    }
    async function queue(count) {
        await t.db.query('DELETE FROM run_jobs');
        sent.length = 0;
        cancels.length = 0;
        for (let i = 0; i < count; i++) {
            await store.mint(t.db, {
                class: 'function', args: {}, artifact: { name: 'test', version: '1.0.0' },
                limits: { wall_ms: 30_000, cpu_ms: 30_000, mem_bytes: 268_435_456 },
            }, { projectId: ids.newId('project'), requester: 'svc:test', idempotencyKey: `seat:${count}:${i}`, now: at - 1000 + i });
        }
    }
    const placedOn = async () => (await t.db.many("SELECT node_id, count(*)::int AS n FROM run_jobs WHERE state IN ('placed', 'running') GROUP BY node_id"))
        .reduce((m, r) => ({ ...m, [r.node_id]: r.n }), {});
    try {
        for (const waiting of [1, 20, 200]) {
            await check(`a tick with ${waiting} waiting job${waiting === 1 ? '' : 's'} reads who is placed once`, async () => {
                await queue(waiting);
                published = [offer(BIG, 3), offer(SMALL, 2)];
                const { p, stream } = poller();
                reads.list = 0; reads.one = 0;
                await p.tick();
                assert.equal(p.status().errors, 0, p.status().last_error);
                assert.equal(reads.list, 1, `the whole list is read once a tick, not once per waiting job (${reads.list} reads)`);
                // A send reads only the machine it goes to, and only for a job that is sent.
                assert.equal(reads.one, sent.length, 'one narrow read per send');
                const on = await placedOn();
                assert.ok((on[BIG] || 0) <= 3 && (on[SMALL] || 0) <= 2, `no machine past its slots: ${JSON.stringify(on)}`);
                assert.equal(sent.length, Math.min(waiting, 5), 'the tick still fills every free slot it can');
                // The next tick reads afresh: what it placed last time is in the database now.
                reads.list = 0;
                await p.tick();
                assert.equal(reads.list, waiting > 5 ? 1 : 0, 'a full house still reads once; nothing waiting reads nothing');
                assert.equal(sent.length, Math.min(waiting, 5), 'full machines take nothing more');
                stream.close();
            });
        }

        await check('two jobs of one tick never take the same slot', async () => {
            await queue(4);
            published = [offer(SMALL, 1)];
            const { p, stream } = poller();
            await p.tick();
            assert.deepEqual(await placedOn(), { [SMALL]: 1 });
            assert.equal(sent.length, 1);
            stream.close();
        });

        for (const reversed of [false, true]) {
            await check(`two pollers at once never fill a machine past its slots (${reversed ? 'each taking other jobs first' : 'the same jobs first'})`, async () => {
                await queue(12);
                published = [offer(BIG, 3), offer(SMALL, 1)];
                const a = poller();
                const b = poller({ reversed });
                await Promise.all([a.p.tick(), b.p.tick()]);
                await Promise.all([a.p.tick(), b.p.tick()]);
                assert.equal(a.p.status().errors + b.p.status().errors, 0, a.p.status().last_error || b.p.status().last_error);
                const on = await placedOn();
                assert.ok((on[BIG] || 0) <= 3 && (on[SMALL] || 0) <= 1, `no machine past its slots: ${JSON.stringify(on)}`);
                const held = [...new Set(sent.map((s) => `${s.node} ${s.id}`))].reduce((m, k) => { const n = k.split(' ')[0]; return { ...m, [n]: (m[n] || 0) + 1 }; }, {});
                assert.ok((held[BIG] || 0) <= 3 && (held[SMALL] || 0) <= 1, `no machine was sent more jobs than its slots: ${JSON.stringify(held)}`);
                assert.equal(new Set(sent.map((s) => s.id)).size, sent.length, 'no job is sent by both pollers');
                assert.deepEqual(cancels, [], 'so no poller stops a job the other one placed');
                assert.equal((on[BIG] || 0) + (on[SMALL] || 0), 4, `between them they still fill every slot: ${JSON.stringify(on)}`);
                a.stream.close(); b.stream.close();
            });
        }

        await check('a job placed outside a tick (dispatch.place) still reads afresh', async () => {
            await queue(1);
            published = [offer(SMALL, 1)];
            const placement = createPlacement({ config, db, fetchImpl, now: () => at, log: { warn() {}, debug() {} }, choices: { allowsCommunity: async () => false } });
            const row = (await t.db.many("SELECT * FROM run_jobs WHERE state = 'queued'"))[0];
            reads.list = 0;
            assert.equal((await placement.choose(row))?.node_id, SMALL);
            assert.equal((await placement.choose(row))?.node_id, SMALL);
            assert.equal(reads.list, 2, 'no tick, no shared list');
        });
    } finally {
        await t.close();
    }
    done();
})();
