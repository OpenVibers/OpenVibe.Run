'use strict';
// Every send claims its job first (12-30), not only a send to a machine that reports free worker slots: two pollers
// (two Run processes) that take the same queued job never both send it, whatever offer they chose, so the slower one
// never stops on Bot (or at the browser provider) the job the faster one placed. A machine that reports no slots and
// the managed-browser provider report none, and that send went out unclaimed. Real placement, poller and store on a
// migrated database; only Network's offer list, Bot and the provider are stubs.
//   node test/placement-claim-every-send.test.js
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { testDb } = require('./helpers/db');
const { check, done } = require('./helpers/app');
const store = require('../server/jobs/store');
const { createPoller } = require('../server/jobs/poller');
const { createJobStream } = require('../server/jobs/stream');
const { createPlacement } = require('../server/dispatch/placement');

const NODE = `dev_${ids.ulid()}`;

(async () => {
    const t = await testDb();
    let at = Date.now();
    const clock = () => at;
    const config = {
        network: { url: 'http://network.invalid', internalUrl: 'http://network.invalid' }, compute: {},
        dispatch: { maxPerTick: 200, pollMs: 1000, unknownPolls: 2, offersTtlMs: 60_000, timeoutMs: 1000 },
        stream: { ringBytes: 1024 * 1024, maxPerJob: 4 },
    };
    // A machine that states no worker slots (capacity is optional in platform.resource-offer@1).
    const nodeOffer = () => ({
        offer_id: `off_${NODE}`, kind: 'node', node_id: NODE, region: 'eu', trust: 'first-party', capabilities: ['worker:function'],
        health: { status: 'up', checked_at: new Date(at).toISOString() }, pricing: { model: 'prepaid' }, updated_at: new Date(at - 60_000).toISOString(),
    });
    const providerOffer = () => ({
        offer_id: 'off_browser_01', kind: 'provider', provider: 'browser-provider', region: 'eu-west', trust: 'first-party',
        capabilities: ['worker:browser'], health: { status: 'up', checked_at: new Date(at).toISOString() }, pricing: { model: 'prepaid' },
        updated_at: new Date(at - 60_000).toISOString(),
    });
    const fetchImpl = async (href) => ({ ok: true, status: 200, json: async () => ({ offers: /kind=provider/.test(href) ? [providerOffer()] : [nodeOffer()] }) });
    const sent = [];
    const cancels = [];
    let failNext = 0;
    const later = () => new Promise((r) => setTimeout(r, 2));
    // reversed: a poller that walks the waiting jobs newest first, as a second Run process whose page cursor is elsewhere.
    function poller({ reversed = false } = {}) {
        const stream = createJobStream({ config });
        const placement = createPlacement({ config, db: t.db, fetchImpl, now: clock, log: { warn() {}, debug() {} },
            choices: { allowsCommunity: async () => false }, providers: { 'browser-provider': ['browser'] } });
        const send = async (to, id) => {
            await later();   // a send takes a moment, as an HTTP call does: the other poller's tick runs in between
            if (failNext > 0) { failNext--; throw Object.assign(new Error('no answer within 1000 ms'), { code: 'run.dispatch.unavailable', retryable: true }); }
            sent.push({ to, id });
        };
        const bot = {
            enabled: true,
            send: async ({ nodeId, job }) => { await send(nodeId, job.id); return { sent: true, job: { state: 'queued' } }; },
            state: async (id) => ({ job: { id, state: 'queued' }, stdout: { text: '', first_seq: null, last_seq: null } }),
            cancel: async (id) => { cancels.push(id); return { sent: true }; },
        };
        const provider = {
            enabled: true,
            send: async ({ job }) => { await send('browser-provider', job.id); return { created: true }; },
            state: async () => null,
            cancel: async (id) => { cancels.push(id); return { cancelled: true }; },
        };
        const own = reversed ? { ...store, waiting: async (...args) => (await store.waiting(...args)).reverse() } : store;
        const p = createPoller({ config, db: t.db, store: own, stream, bot, provider, placement, now: clock,
            events: { started: async () => {}, ofState: async () => {} }, log: { warn() {}, error() {} } });
        return { p, stream, placement };
    }
    async function queue(count, cls) {
        await t.db.query('DELETE FROM run_jobs');
        sent.length = 0;
        cancels.length = 0;
        for (let i = 0; i < count; i++) {
            await store.mint(t.db, {
                class: cls, args: {}, artifact: { name: 'test', version: '1.0.0' },
                limits: { wall_ms: 30_000, cpu_ms: 30_000, mem_bytes: 268_435_456 },
            }, { projectId: ids.newId('project'), requester: 'svc:test', idempotencyKey: `claim:${cls}:${count}:${i}:${at}`, now: at - 1000 + i });
        }
    }
    try {
        for (const [cls, where] of [['function', 'a machine that states no slots'], ['browser', 'the managed-browser provider']]) {
            for (const reversed of [false, true]) {
                await check(`two pollers never both send one job to ${where} (${reversed ? 'each taking other jobs first' : 'the same jobs first'})`, async () => {
                    await queue(4, cls);
                    const a = poller();
                    const b = poller({ reversed });
                    await Promise.all([a.p.tick(), b.p.tick()]);
                    assert.equal(a.p.status().errors + b.p.status().errors, 0, a.p.status().last_error || b.p.status().last_error);
                    assert.equal(new Set(sent.map((s) => s.id)).size, sent.length, `no job is sent by both pollers: ${JSON.stringify(sent)}`);
                    assert.deepEqual(cancels, [], 'so no poller stops a job the other one placed');
                    const placed = await t.db.value("SELECT count(*)::int FROM run_jobs WHERE state = 'placed'");
                    assert.equal(placed, 4, 'between them every job is placed');
                    a.stream.close(); b.stream.close();
                });
            }
        }

        await check('a send that timed out keeps its job from another poller for the hold, then frees it', async () => {
            await queue(1, 'function');
            const a = poller();
            const b = poller();
            failNext = 1;
            await a.p.tick();
            assert.equal(sent.length, 0, 'the send timed out');
            const row = await t.db.one("SELECT * FROM run_jobs WHERE state = 'queued'");
            assert.equal(row.job.seat && row.job.seat.node, NODE, 'the claim stays on the queued job');
            await b.p.tick();
            assert.equal(sent.length, 0, 'another poller does not send a job whose send may still have landed');
            at += 61_000;
            await b.p.tick();
            assert.deepEqual(sent.map((s) => s.id), [row.id], 'after the hold another poller sends it');
            a.stream.close(); b.stream.close();
        });
    } finally {
        await t.close();
    }
    done();
})();
