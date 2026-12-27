'use strict';
// Counts and receipts only: all rows are synthetic, the background job loop
// and dispatcher are off, and the only HTTP traffic is the local test app.
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const store = require('../server/jobs/store');

const DETAIL = 'No computer was free for this job in the time it had. Try again in a while.';
const WAITING = 'run_jobs_waiting';
const EXPIRED = 'run_jobs_expired_unplaced_total';
const readMetric = (text, metric, kind) => {
    const line = text.split('\n').find((s) => s.startsWith(metric + '{class="' + kind + '"} '));
    return line ? Number(line.split(' ').at(-1)) : undefined;
};

(async () => {
    const t = await boot();
    const project = contracts.ids.newId('project');
    const node = contracts.ids.newId('device');
    const now = () => Date.now();
    const metrics = async () => {
        const r = await t.call('GET', '/metrics', { token: null });
        assert.strictEqual(r.status, 200, r.text);
        return r.text;
    };
    const settle = (id, opts) => store.settle(t.db, id, { at: now(), ...opts });
    const detail = async (id) => {
        const r = await t.call('GET', '/api/v1/jobs/' + id, { cap: ['run.job.read'], project, sub: 'svc:builder' });
        assert.strictEqual(r.status, 200, r.text);
        return r.json;
    };
    try {
        const linux = await t.submit({ class: 'linux', artifact: undefined }, { project });
        const fn = await t.submit({}, { project });
        await check('queue counts by class, including zero series', async () => {
            const m = await metrics();
            assert.match(m, /# TYPE run_jobs_waiting gauge/);
            assert.match(m, /# TYPE run_jobs_expired_unplaced_total counter/);
            assert.strictEqual(readMetric(m, WAITING, 'linux'), 1);
            assert.strictEqual(readMetric(m, WAITING, 'function'), 1);
            assert.strictEqual(readMetric(m, WAITING, 'gpu'), 0);
            assert.strictEqual(readMetric(m, EXPIRED, 'linux'), 0);
        });
        await check('unplaced expiry raises its class counter once; rereads and second settlement do not', async () => {
            const opts = { state: 'expired', exit: 'ttl', errorCode: 'run.job.unplaceable', errorDetail: 'old internal detail' };
            assert.strictEqual((await settle(linux.id, opts)).changed, true);
            assert.strictEqual((await settle(linux.id, opts)).changed, false);
            for (const m of await Promise.all([metrics(), metrics()])) {
                assert.strictEqual(readMetric(m, EXPIRED, 'linux'), 1);
                assert.strictEqual(readMetric(m, EXPIRED, 'function'), 0);
                assert.strictEqual(readMetric(m, WAITING, 'linux'), 0);
            }
        });
        await check('placement removes waiting gauge; a failed or expired placed job does not count as unplaced', async () => {
            // A saved placed-state fixture, not a dispatch.
            await t.db.exec("UPDATE run_jobs SET state = 'placed', node_id = $2 WHERE id = $1", [fn.id, node]);
            let m = await metrics();
            assert.strictEqual(readMetric(m, WAITING, 'function'), 0);
            assert.strictEqual(readMetric(m, EXPIRED, 'function'), 0);
            assert.strictEqual((await settle(fn.id, { state: 'failed', exit: 'failed', errorDetail: 'worker failed' })).changed, true);
            const placed = await t.submit({}, { project });
            await t.db.exec("UPDATE run_jobs SET state = 'placed', node_id = $2 WHERE id = $1", [placed.id, node]);
            await settle(placed.id, { state: 'expired', exit: 'ttl', errorDetail: 'placed ttl' });
            m = await metrics();
            assert.strictEqual(readMetric(m, EXPIRED, 'function'), 0);
            assert.strictEqual(readMetric(m, EXPIRED, 'linux'), 1);
        });
        await check('the existing guarded job detail and list show the sentence and preserve the code', async () => {
            assert.strictEqual((await store.get(t.db, linux.id)).error_detail, DETAIL, 'new stored detail');
            const job = await detail(linux.id);
            assert.deepStrictEqual(job.error, { code: 'run.job.unplaceable', detail: DETAIL });
            // Before this release, an ended row carried the old detail.
            await t.db.exec("UPDATE run_jobs SET error_detail = 'old internal detail' WHERE id = $1", [linux.id]);
            assert.deepStrictEqual((await detail(linux.id)).error, { code: 'run.job.unplaceable', detail: DETAIL });
            const list = await t.call('GET', '/api/v1/jobs', { cap: ['run.job.list'], project, sub: 'svc:builder' });
            assert.strictEqual(list.status, 200, list.text);
            assert.deepStrictEqual(list.json.jobs.find((j) => j.id === linux.id).error, { code: 'run.job.unplaceable', detail: DETAIL });
        });
        await check('an unplaced plain TTL is counted but retains its distinct error', async () => {
            const waited = await t.submit({}, { project });
            await settle(waited.id, { state: 'expired', exit: 'ttl', errorDetail: 'ordinary expiry' });
            const m = await metrics();
            assert.strictEqual(readMetric(m, EXPIRED, 'function'), 1);
            assert.strictEqual(readMetric(m, WAITING, 'function'), 0);
            assert.deepStrictEqual((await detail(waited.id)).error, { code: 'run.job.ttl', detail: 'ordinary expiry' });
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
