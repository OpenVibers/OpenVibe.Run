'use strict';
/**
 * ADR-033: when a person deletes their account, their jobs stay as the project's record (requester `user:deleted`), but
 * what they sent in them does not. An ended job loses every argument in the erasure itself, short ones too; one still
 * queued or running keeps them (a node may need them) until it ends, and the next sweep takes them then. Jobs tombstoned
 * before this change are found by the same sweep. A repeat of an erased job's key is a conflict, never "the same request".
 */
const assert = require('assert');
const { testDb } = require('./helpers/db');
const { create } = require('../server/account-data');
const store = require('../server/jobs/store');
const argsEnd = require('../server/jobs/args-end');

const A = 'usr_01JZ0000000000000000000AAA';
const A2 = 'usr_01JZ0000000000000000000AA2';   // an account merged into A's: erased with it
const B = 'usr_01JZ0000000000000000000BBB';
const PROJECT = 'proj_1';
const SOUND = 'q'.repeat(6000);
const ARGS = { prompt: 'my own words', audio_b64: SOUND };
const body = (args = ARGS) => ({
    class: 'function', artifact: { name: 'thumbnail', version: '1.2.0' }, args,
    limits: { wall_ms: 30_000, cpu_ms: 30_000, mem_bytes: 268_435_456 },
});

(async () => {
    const d = await testDb();
    const db = d.db;
    try {
        const now = Date.now();
        const mint = (usr, key, at = now) => store.mint(db, body(), { projectId: PROJECT, requester: usr ? `user:${usr}` : 'user:deleted', idempotencyKey: key, now: at });
        const job = (id) => db.maybe('SELECT * FROM run_jobs WHERE id = $1', [id]);
        const end = (id, at = now + 1000) => db.tx((t) => store.settle(t, id, { state: 'succeeded', exit: 'exited', code: 0, at }));
        const ids = {};
        for (const [name, usr] of [['ended', A], ['cut', A], ['running', A], ['queued', A], ['merged', A2], ['bo', B], ['before', null]]) {
            ids[name] = (await mint(usr, `k-${name}`, name === 'before' ? Date.UTC(2026, 0, 1) : now)).row.id;
        }
        for (const name of ['ended', 'cut', 'merged', 'before']) await end(ids[name]);
        await db.exec("UPDATE run_jobs SET state = 'running', node_id = 'node_1', started_ms = $2 WHERE id = $1", [ids.running, now]);
        // 'cut' already lost its long text to the ended-arguments sweep; its short one is still there.
        await argsEnd.sweep(db, { since: now - 1000, now: now + 2 * 86_400_000 });
        assert.deepStrictEqual((await job(ids.cut)).job.args, { prompt: 'my own words' }, 'set-up: only the long text was cut');
        await end(ids.bo);

        const counts = await create({ db }).erase([A, A2]);
        assert.strictEqual(counts.erased.run_job_args, 3, `three ended jobs lost their arguments: ${JSON.stringify(counts)}`);
        for (const name of ['ended', 'cut', 'merged']) {
            const row = await job(ids[name]);
            assert.deepStrictEqual(row.job.args, {}, `${name}: no argument is left, short or long`);
            assert.strictEqual(row.args_ended, argsEnd.ERASED, `${name}: no hash of them either`);
            assert.strictEqual(row.requester, 'user:deleted');
            assert.strictEqual(row.state, 'succeeded', `${name}: the record of the work stays`);
        }
        assert.deepStrictEqual((await job(ids.running)).job.args, ARGS, 'a running job keeps what its node may still read');
        assert.deepStrictEqual((await job(ids.queued)).job.args, ARGS, 'a queued one too: it is sent from the row');
        assert.deepStrictEqual((await job(ids.bo)).job.args, ARGS, "someone else's job is untouched");
        assert.strictEqual((await job(ids.bo)).requester, `user:${B}`);

        // A repeat of an erased job's key: nothing is left to compare it to, so it is not answered as the first job.
        await assert.rejects(mint(A, 'k-ended'), (e) => e.status === 409 && e.code === 'run.idempotency.conflict', 'a repeat is a conflict');
        const empty = store.mint(db, body({}), { projectId: PROJECT, requester: `user:${A}`, idempotencyKey: 'k-ended', now });
        await assert.rejects(empty, (e) => e.status === 409, 'even one with no arguments, which the emptied row would match');
        assert.strictEqual((await mint(B, 'k-bo')).created, false, "Bo's repeat is still his first job");

        // The ended-arguments sweep never brings a hash back.
        await argsEnd.sweep(db, { since: 0, now: now + 30 * 86_400_000 });
        assert.strictEqual((await job(ids.ended)).args_ended, argsEnd.ERASED);

        // The running job ends after the erasure; the next tick takes its arguments, and those of a job tombstoned before
        // this change (made before the ended-arguments start date, too). A queued one keeps them.
        await end(ids.running, now + 5000);
        const [one, two] = await Promise.all([argsEnd.eraseDeleted(db, { batch: 1 }), argsEnd.eraseDeleted(db, { batch: 1 })]);
        assert.strictEqual(one + two, 2, `two sweeps at once erase each job once: ${one} + ${two}`);
        for (const name of ['running', 'before']) {
            const row = await job(ids[name]);
            assert.deepStrictEqual(row.job.args, {}, `${name}: its arguments left once it had ended`);
            assert.strictEqual(row.args_ended, argsEnd.ERASED);
        }
        assert.strictEqual(Number((await job(ids.running)).updated_at), now + 5000, 'the job itself did not change');
        assert.deepStrictEqual((await job(ids.queued)).job.args, ARGS, 'the queued job still has what it will be sent');
        const bo = await job(ids.bo);
        assert.deepStrictEqual(bo.job.args, { prompt: 'my own words' }, "Bo's short text is still his (his long one left by the usual sweep)");
        assert.notStrictEqual(bo.args_ended, argsEnd.ERASED, 'and his hash stays, so his repeats still compare');
        assert.strictEqual(await argsEnd.eraseDeleted(db), 0, 'never twice');
        await end(ids.queued, now + 6000);
        assert.strictEqual(await argsEnd.eraseDeleted(db), 1, 'the queued job, once it ended');
        console.log("  ✓ a deleted account's jobs lose their arguments once ended, and a repeat is a conflict");
    } finally { await d.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
