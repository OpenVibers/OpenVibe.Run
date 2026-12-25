'use strict';
/**
 * scripts/backfill-args-end.js: the one-off that takes the long text arguments out of jobs created before the sweep's
 * start date (args-end.js SINCE), which the sweep itself never touches.
 *
 *   node test/args-end-backfill.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const HOUR = 3600_000;
const quiet = { error() {} };

async function main() {
    const t = await boot();
    const argsEnd = require('../server/jobs/args-end');
    const store = require('../server/jobs/store');
    const { backfill } = require('../scripts/backfill-args-end');
    const project = contracts.ids.newId('project');
    const as = { cap: ['run.job.submit'], project, sub: 'svc:builder' };
    const sound = 's'.repeat(6000);
    const args = { audio_b64: sound, language: 'en' };
    const body = { ...t.request(), args };
    const submit = (key, b = body) => t.call('POST', '/api/v1/jobs', { body: b, ...as, key });
    const row = (id) => t.db.maybe('SELECT * FROM run_jobs WHERE id = $1', [id]);
    const old = argsEnd.SINCE - 3 * 24 * HOUR;
    /** A job as the release before the sweep left it: created days before SINCE, ended an hour later (or not). */
    async function oldJob(key, { b = body, end = true } = {}) {
        const id = (await submit(key, b)).json.job.id;
        if (end) await t.db.tx((tx) => store.settle(tx, id, { state: 'cancelled', exit: 'cancelled', at: old + HOUR }));
        await t.db.exec('UPDATE run_jobs SET created_at = $2, updated_at = $3 WHERE id = $1', [id, old, old + HOUR]);
        return id;
    }
    try {
        await check('the jobs before the start date lose their long texts only when the backfill is applied', async () => {
            const ended = await oldJob('old:1');
            const open = await oldJob('old:2', { end: false });
            const plain = await oldJob('old:3', { b: t.request() });
            await argsEnd.sweep(t.db, { now: Date.now() + 30 * 24 * HOUR });
            assert.strictEqual((await row(ended)).job.args.audio_b64, sound, 'the regular sweep leaves an old row alone');
            const fresh = (await submit('new:1')).json.job.id;
            const created = Number((await row(fresh)).created_at);
            await t.db.tx((tx) => store.settle(tx, fresh, { state: 'cancelled', exit: 'cancelled', at: created + 1000 }));

            const dry = await backfill(t.db, { log: quiet });
            assert.deepStrictEqual(dry, { mode: 'dry-run', due: 2, looked: 0, left: null });
            assert.strictEqual((await row(ended)).job.args.audio_b64, sound, 'a dry run writes nothing');

            const run = await backfill(t.db, { apply: true, batch: 1, pauseMs: 0, now: created + 7 * HOUR, log: quiet });
            assert.deepStrictEqual(run, { mode: 'apply', due: 2, looked: 2, left: 0 });
            const after = await row(ended);
            assert.deepStrictEqual(after.job.args, { language: 'en' }, 'the sound is gone, the short argument stays');
            assert.deepStrictEqual(after.args_ended, { audio_b64: { sha256: crypto.createHash('sha256').update(sound).digest('hex'), bytes: 6000 } });
            assert.strictEqual(Number(after.updated_at), old + HOUR, 'the job itself did not change');
            assert.deepStrictEqual((await row(plain)).args_ended, {}, 'nothing long: looked at once');
            assert.strictEqual((await row(open)).job.args.audio_b64, sound, 'a job that never ended keeps it');
            assert.strictEqual((await row(fresh)).args_ended, null, 'a job after the start date is the sweep\'s, not the backfill\'s');

            assert.deepStrictEqual(await backfill(t.db, { apply: true, pauseMs: 0, log: quiet }), { mode: 'apply', due: 0, looked: 0, left: 0 }, 'run again: nothing twice');
            const again = await submit('old:1');
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(again.json.job.id, ended, 'a repeat of the old request is still the same request');
            assert.strictEqual((await submit('old:1', { ...body, args: { ...args, audio_b64: `${sound}x` } })).status, 409, 'and other sound is another');
        });

        await check('two backfills at once look at each row once', async () => {
            const ids = [];
            for (let i = 0; i < 5; i++) ids.push(await oldJob(`pair:${i}`));
            const [a, b] = await Promise.all([1, 2].map(() => backfill(t.db, { apply: true, batch: 2, pauseMs: 0, log: quiet })));
            assert.strictEqual(a.looked + b.looked, 5, JSON.stringify([a, b]));
            for (const id of ids) assert.strictEqual((await row(id)).job.args.audio_b64, undefined);
        });

        await check('an old job of a deleted account stays erased: the backfill neither counts nor rewrites it', async () => {
            const gone = await oldJob('deleted:1');
            await t.db.exec(`UPDATE run_jobs SET requester = 'user:deleted' WHERE id = $1`, [gone]);
            assert.strictEqual(await argsEnd.eraseDeleted(t.db), 1);
            assert.deepStrictEqual(await backfill(t.db, { log: quiet }), { mode: 'dry-run', due: 0, looked: 0, left: null });
            assert.deepStrictEqual(await backfill(t.db, { apply: true, pauseMs: 0, log: quiet }), { mode: 'apply', due: 0, looked: 0, left: 0 });
            const after = await row(gone);
            assert.strictEqual(after.args_ended, argsEnd.ERASED);
            assert.deepStrictEqual(after.job.args, {});
        });

        await check('a database that fails is a failure, never "nothing left"', async () => {
            await oldJob('fail:1');
            const failing = { maybe: (...a) => t.db.maybe(...a), many: async () => { throw Object.assign(new Error('down'), { code: '57P01' }); } };
            await assert.rejects(backfill(failing, { apply: true, pauseMs: 0, log: quiet }), /down/);
        });
    } finally {
        await t.close();
    }
    done();
}

main().catch((e) => { console.error(e); process.exit(1); });
