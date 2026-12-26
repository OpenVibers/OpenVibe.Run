'use strict';
/**
 * Reattachable session output (item 125): one bounded byte stream per session. Producers append at
 * monotonic offsets; a consumer reattaching with its last offset receives exactly the bytes after it —
 * no duplicates on reconnect, no silent gaps (eviction reports `truncated` with the retained base).
 *
 *   node test/sessions-output.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { ids } = require('openvibe-contracts');

(async () => {
await check('append assigns monotonic offsets; reattach by offset dedups; eviction flags truncation', async () => {
    const t = await boot({ env: { RUN_SESSION_OUTPUT_CAP_BYTES: '64' } });
    try {
        const { sessions } = t.app.locals;
        const ada = ids.newId('user');
        const created = await sessions.create(ada, null, { kind: 'browser', width: 1024, height: 700 }).catch((e) => e);
        assert.ok(created && created.row, `session created: ${created && created.stack || JSON.stringify(created).slice(0, 200)}`);
        const id = created.row.id;

        const a = await sessions.appendOutput(id, 'stdout', 'hello ');
        assert.deepStrictEqual([a.startByte, a.nextByte], [0, 6]);
        const b = await sessions.appendOutput(id, 'stderr', 'oops\n');
        assert.deepStrictEqual([b.startByte, b.nextByte], [6, 11]);

        // Reattach from 0, then from the returned cursor: no byte served twice.
        let read = await sessions.readOutput(id, { fromByte: 0 });
        assert.strictEqual(read.chunks.map((c) => c.text).join(''), 'hello oops\n');
        assert.strictEqual(read.nextByte, 11);
        assert.strictEqual(read.truncated, false);
        read = await sessions.readOutput(id, { fromByte: read.nextByte });
        assert.deepStrictEqual(read.chunks, [], 'nothing new after the cursor');
        const c = await sessions.appendOutput(id, 'stdout', 'again');
        assert.strictEqual(c.startByte, 11);
        read = await sessions.readOutput(id, { fromByte: 11 });
        assert.strictEqual(read.chunks.map((x) => x.text).join(''), 'again');
        assert.strictEqual(read.chunks[0].stream, 'stdout');

        // Validation: bad stream, oversized chunk, unknown session.
        await assert.rejects(() => sessions.appendOutput(id, 'bogus', 'x'), (e) => e.status === 422);
        await assert.rejects(() => sessions.appendOutput(id, 'stdout', 'x'.repeat(300000)), (e) => e.status === 422);
        await assert.rejects(() => sessions.appendOutput('ses_01J8Z4M2Q0R7T9YV3K6N8P1W2A9', 'stdout', 'x'), (e) => e.status === 404);
        await assert.rejects(() => sessions.readOutput('ses_01J8Z4M2Q0R7T9YV3K6N8P1W2A9'), (e) => e.status === 404);
    } finally { await t.close(); }
});

await check('retention cap evicts oldest whole chunks and a lagging reader is told', async () => {
    const t = await boot({});
    try {
        const { sessions } = t.app.locals;
        const ada = ids.newId('user');
        const created = await sessions.create(ada, null, { kind: 'browser', width: 1024, height: 700 });
        const id = created.row.id;
        // Cap is 1 MiB by default; drive offsets with multi-chunk appends past a small service cap instead:
        // this harness boots the default config, so verify eviction semantics on the store directly.
        const store = require('../server/sessions/store');
        const db = t.db;
        for (let i = 0; i < 5; i++) await store.appendOutput(db, id, 'stdout', `chunk-${i}-`.padEnd(40, '-'), { capBytes: 100 });
        const read = await sessions.readOutput(id, { fromByte: 0 });
        assert.strictEqual(read.truncated, true, 'reader at 0 missed evicted bytes and is told');
        assert.ok(read.baseByte > 0, `base advanced: ${read.baseByte}`);
        const texts = read.chunks.map((c) => c.text).join('');
        assert.ok(texts.includes('chunk-4'), 'newest bytes retained');
        assert.ok(!texts.includes('chunk-0'), 'oldest bytes evicted');
        // A reader at the retained base is not truncated and sees no gap.
        const atBase = await sessions.readOutput(id, { fromByte: read.baseByte });
        assert.strictEqual(atBase.truncated, false);
        assert.strictEqual(atBase.chunks.map((c) => c.text).join(''), texts);
    } finally { await t.close(); }
});

await check('a database already migrated through every migration numbered below it takes the output migration on upgrade', async () => {
    // Production runs main's migrations first; the SDK refuses a migration numbered below one already applied
    // ("older than applied migration …"), so this one has to come after all of them (and the test copies only those).
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { createDb } = require('openvibe-sdk/db');
    const { MIGRATIONS } = require('../server/db');
    const mine = fs.readdirSync(MIGRATIONS).find((f) => /^\d{4,}_session_output\.sql$/.test(f));
    assert.ok(mine, 'the output migration exists');
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'run-mig-'));
    const db = createDb({ pglite: true, service: 'run-migrate-test', max: 1, log: { log() {}, warn() {}, error() {} } });
    try {
        // Only the migrations numbered below this one: copying every other file would also copy the next migration
        // anyone adds, and then the SDK refuses this one as older than an applied one.
        const num = (f) => parseInt(f, 10);
        for (const f of fs.readdirSync(MIGRATIONS)) if (f.endsWith('.sql') && num(f) < num(mine)) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
        await db.migrate({ dir: before, log: { log() {} } });
        const out = await db.migrate({ dir: MIGRATIONS, log: { log() {} } });
        // It applies first; any migration numbered after it (someone's next) may follow it here.
        assert.strictEqual(out.applied.map((m) => m.name)[0], 'session_output');
        assert.strictEqual(Number(await db.value('SELECT count(*)::int FROM session_output_chunks')), 0);
    } finally { await db.close(); fs.rmSync(before, { recursive: true, force: true }); }
});

done();
})().catch((e) => { console.error(e); process.exit(1); });
