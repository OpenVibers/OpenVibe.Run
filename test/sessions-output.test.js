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

await check('concurrent appends to one session take distinct, contiguous offsets and a read returns each byte once', async () => {
    // On PostgreSQL (npm run test:pg) these appends run on separate connections at once; without the session's lock
    // two read the same MAX(start_byte + byte_len) and write overlapping chunks.
    const t = await boot({});
    try {
        const { sessions } = t.app.locals;
        const id = (await sessions.create(ids.newId('user'), null, { kind: 'browser', width: 1024, height: 700 })).row.id;
        const texts = Array.from({ length: 24 }, (_, i) => `line-${String(i).padStart(2, '0')}|`);
        const out = await Promise.all(texts.map((x) => sessions.appendOutput(id, 'stdout', x)));
        const starts = out.map((o) => o.startByte).sort((a, b) => a - b);
        assert.deepStrictEqual(starts, texts.map((_, i) => i * texts[0].length), 'every chunk at its own offset, no gap');
        const rows = await t.db.many('SELECT start_byte, byte_len FROM session_output_chunks WHERE session_id = $1 ORDER BY start_byte', [id]);
        rows.forEach((r, i) => { if (i) assert.strictEqual(Number(r.start_byte), Number(rows[i - 1].start_byte) + Number(rows[i - 1].byte_len), 'chunks never overlap'); });
        const read = await sessions.readOutput(id, { fromByte: 0 });
        const joined = read.chunks.map((c) => c.text).join('');
        assert.strictEqual(joined.length, texts.join('').length);
        assert.deepStrictEqual(joined.split('|').filter(Boolean).sort(), texts.map((x) => x.slice(0, -1)).sort(), 'each append exactly once');
        assert.strictEqual(read.nextByte, read.endByte, 'the cursor stops at the end');
        // And the database itself refuses a second chunk at an offset already written.
        await assert.rejects(t.db.exec(`INSERT INTO session_output_chunks (session_id, stream, start_byte, byte_len, data, created_at)
            VALUES ($1, 'stdout', 0, 1, 'x', 1)`, [id]), (e) => e.code === '23505');
    } finally { await t.close(); }
});

await check('multibyte output: a read cuts only between characters and the cursor never lands inside one', async () => {
    const t = await boot({});
    try {
        const { sessions } = t.app.locals;
        const id = (await sessions.create(ids.newId('user'), null, { kind: 'browser', width: 1024, height: 700 })).row.id;
        const text = 'a€bé😀c日本😀';   // 1, 3, 1, 2, 4, 1, 3, 3, 4 bytes
        await sessions.appendOutput(id, 'stdout', text.slice(0, 4));
        await sessions.appendOutput(id, 'stderr', text.slice(4));
        const total = Buffer.byteLength(text);
        for (let limit = 1; limit <= 6; limit++) {
            let from = 0; let got = '';
            for (let n = 0; n < 40 && from < total; n++) {
                const r = await sessions.readOutput(id, { fromByte: from, limitBytes: limit });
                assert.ok(r.nextByte > from, `limit ${limit}: the read at ${from} moves on`);
                for (const c of r.chunks) assert.ok(!c.text.includes('\uFFFD'), `limit ${limit}: no replacement character in ${JSON.stringify(c.text)}`);
                got += r.chunks.map((c) => c.text).join('');
                from = r.nextByte;
            }
            assert.strictEqual(got, text, `limit ${limit}: the reads join to exactly what was written`);
            assert.strictEqual(from, total);
        }
        // An offset inside a character starts at the next whole one ('€' is bytes 1..3, so 2 starts at 'b').
        const inside = await sessions.readOutput(id, { fromByte: 2 });
        assert.strictEqual(inside.chunks[0].startByte, 4);
        assert.strictEqual(inside.chunks.map((c) => c.text).join(''), text.slice(2));
        // An offset past the end is the end: the next append is read from there.
        const past = await sessions.readOutput(id, { fromByte: total + 50 });
        assert.deepStrictEqual([past.chunks, past.nextByte], [[], total]);
    } finally { await t.close(); }
});

await check('RUN_SESSION_OUTPUT_CAP_BYTES sets the retention the service uses', async () => {
    const t = await boot({ env: { RUN_SESSION_OUTPUT_CAP_BYTES: '2kb' } });
    try {
        const { sessions } = t.app.locals;
        const id = (await sessions.create(ids.newId('user'), null, { kind: 'browser', width: 1024, height: 700 })).row.id;
        for (let i = 0; i < 3; i++) await sessions.appendOutput(id, 'stdout', String(i).repeat(1000));
        const read = await sessions.readOutput(id, { fromByte: 0 });
        assert.deepStrictEqual([read.truncated, read.baseByte, read.endByte], [true, 1000, 3000], 'the oldest chunk went at 2 KiB');
    } finally { await t.close(); }
});

await check('an ended session takes no more output', async () => {
    const t = await boot({});
    try {
        const { sessions } = t.app.locals;
        const s = (await sessions.create('user:' + ids.newId('user'), null, { kind: 'browser', width: 1024, height: 700 })).row;
        await sessions.appendOutput(s.id, 'stdout', 'before');
        await sessions.finish(await sessions.get(s.id), 'ended', 'done');
        await assert.rejects(() => sessions.appendOutput(s.id, 'stdout', 'after'), (e) => e.status === 409 && e.code === 'run.session.output_ended');
        const read = await sessions.readOutput(s.id, { fromByte: 0 });
        assert.strictEqual(read.chunks.map((c) => c.text).join(''), 'before', 'what it printed while open is still readable');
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
