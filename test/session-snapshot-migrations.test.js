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
    assert.equal(snapshotFiles.length, 4, `the four snapshot migrations: ${snapshotFiles.join(', ')}`);

    // Only the migrations numbered below the first snapshot one form the earlier database, and only those up to the
    // last snapshot one are applied after it: a migration someone adds later is neither "already applied" nor new here.
    const num = (f) => Number(f.split('_')[0]);
    const first = Math.min(...snapshotFiles.map(num));
    const last = Math.max(...snapshotFiles.map(num));
    const before = fs.mkdtempSync(path.join(os.tmpdir(), 'run-migrations-'));
    const after = fs.mkdtempSync(path.join(os.tmpdir(), 'run-migrations-'));
    for (const f of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql'))) {
        if (num(f) < first) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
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
    } finally {
        await db.close();
        fs.rmSync(before, { recursive: true, force: true });
        fs.rmSync(after, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
