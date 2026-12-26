'use strict';
// The snapshot migrations (E2) must apply to a database that already runs every earlier migration: production
// has applied main's migrations before this one ships, and the SDK refuses a migration numbered below one it
// has already applied ("number new migrations after the last one"), which would stop Run at boot.
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');
const { MIGRATIONS } = require('../server/db');

(async () => {
    const snapshotFiles = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'))
        .filter((f) => /run_session_snapshots|restore_profile_digest/.test(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8')));
    assert.equal(snapshotFiles.length, 5, `the five snapshot migrations: ${snapshotFiles.join(', ')}`);
    const FK = '0049_snapshot_session_fk.sql';
    assert.ok(snapshotFiles.includes(FK), 'the snapshot-to-session foreign key is one of them');

    // Only the migrations numbered below the first snapshot one form the earlier database, and only those up to the
    // last snapshot one are applied after it: a migration someone adds later is neither "already applied" nor new here.
    const num = (f) => Number(f.split('_')[0]);
    const first = Math.min(...snapshotFiles.map(num));
    const last = Math.max(...snapshotFiles.map(num));
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'run-migrations-'));
    const middle = fs.mkdtempSync(path.join(os.tmpdir(), 'run-migrations-'));
    const after = fs.mkdtempSync(path.join(os.tmpdir(), 'run-migrations-'));
    for (const f of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'))) {
        if (num(f) < first) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
        if (num(f) < num(FK)) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(middle, f));
        if (num(f) <= last) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(after, f));
    }
    const quiet = { log() {}, warn() {}, error() {} };
    const db = createDb({ pglite: true, service: 'run-migrations-test', log: quiet });
    try {
        await db.migrate({ dir: before, log: quiet });
        const out = await db.migrate({ dir: after, log: quiet });
        assert.deepEqual(out.applied.map((m) => `${m.id}_${m.name}.sql`), snapshotFiles, 'only the snapshot migrations are new, and they apply');
        assert.equal(Number(await db.value("SELECT count(*) FROM information_schema.tables WHERE table_name = 'run_session_snapshots'")), 1);
        assert.equal(Number(await db.value("SELECT count(*) FROM information_schema.columns WHERE table_name = 'run_sessions' AND column_name = 'restore_profile_digest'")), 1);
        console.log('ok   snapshot migrations apply after every earlier migration');

        // A database that already has the first snapshot migrations may hold snapshots of sessions erased meanwhile
        // (a capture racing a deletion): 0049 erases those, keeps the rest, and from then on the session owns them.
        const db2 = createDb({ pglite: true, service: 'run-migrations-test', log: quiet });
        try {
            await db2.migrate({ dir: middle, log: quiet });
            await db2.exec(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at)
                VALUES ('ses_kept', 'user:usr_a', 'browser', 'ended', 1280, 720, 900, 60, 'd', 1, 1)`);
            const snap = (id, session, owner) => db2.exec(`INSERT INTO run_session_snapshots (id, session_id, owner, kind, template, width, height, ttl_s, idle_s, task_origins, created_at)
                VALUES ($1, $2, $3, 'browser', 'browser', 1280, 720, 900, 60, '["https://erased.example.test"]', 1)`, [id, session, owner]);
            await snap('snap_kept', 'ses_kept', 'user:usr_a');
            await snap('snap_erased', 'ses_gone', 'user:usr_a');
            await snap('snap_not_owner', 'ses_kept', 'user:usr_b');
            const out = await db2.migrate({ dir: after, log: quiet });
            assert.deepEqual(out.applied.map((m) => `${m.id}_${m.name}.sql`), [FK]);
            assert.deepEqual((await db2.many('SELECT id FROM run_session_snapshots ORDER BY id')).map((r) => r.id), ['snap_kept'], 'leftovers of erased sessions are gone');
            await assert.rejects(snap('snap_late', 'ses_gone', 'user:usr_a'), (e) => e.code === '23503', 'a snapshot needs its session');
            await db2.exec("DELETE FROM run_sessions WHERE id = 'ses_kept'");
            assert.equal(Number(await db2.value('SELECT count(*) FROM run_session_snapshots')), 0, 'erasing a session erases its snapshots');
            console.log('ok   0049 erases leftover snapshots of erased sessions and ties the rest to their session');
        } finally { await db2.close(); }
    } finally {
        await db.close();
        fs.rmSync(before, { recursive: true, force: true });
        fs.rmSync(middle, { recursive: true, force: true });
        fs.rmSync(after, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
