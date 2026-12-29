'use strict';
// The held-restore migration (run_actor_profiles.held) upgrades a database that has every migration numbered below
// it, and builds a fresh one: its number is its own (openvibe-sdk migrate refuses two migrations with one number, and
// one older than an applied migration). Only the files numbered below it are copied, so a later migration anyone
// adds is simply applied after it here and never makes this test fail.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');
const { MIGRATIONS } = require('../server/db');
const { check, done } = require('./helpers/app');

const quiet = { log() {}, warn() {}, error: (...a) => console.error(...a) };
const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
const HELD = files.filter((f) => /^\d{4,}_actor_profile_held\.sql$/.test(f));
const num = (f) => Number(/^(\d+)_/.exec(f)[1]);
const BELOW = HELD.length === 1 ? files.filter((f) => num(f) < num(HELD[0])) : [];
const FROM = HELD.length === 1 ? files.filter((f) => num(f) >= num(HELD[0])) : [];

async function heldColumn(db) {
    return db.maybe(`SELECT data_type FROM information_schema.columns WHERE table_name = 'run_actor_profiles' AND column_name = 'held'`);
}

(async () => {
    await check('every migration has a number of its own, and the held migration is numbered after main\'s 0054', async () => {
        const ids = files.map((f) => (/^(\d{4,})_/.exec(f) || [])[1]);
        assert.ok(ids.every(Boolean), 'every file is NNNN_name.sql');
        const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
        assert.deepEqual(twice, [], `numbers used twice: ${twice.join(', ')}`);
        assert.equal(HELD.length, 1, 'one actor_profile_held migration');
        // Production has applied main's 0054_account_erasure_rows (and 0051_compute_release_attempts, which took this
        // migration's earlier number); a number at or below it would be refused at boot.
        assert.ok(num(HELD[0]) > 54, `${HELD[0]} comes after 0054_account_erasure_rows`);
        for (const f of ['0051_compute_release_attempts.sql', '0054_account_erasure_rows.sql']) assert.ok(BELOW.includes(f), `main's ${f} is numbered below it`);
    });

    await check('upgrade: a database at every migration below it takes the held migration first', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-mig-'));
        const db = createDb({ pglite: true, service: 'run-test', log: quiet });
        try {
            for (const f of BELOW) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f));
            await db.migrate({ dir, log: quiet, windowDays: 0 });
            assert.equal(await heldColumn(db), null, 'the existing database has no held column yet');
            await db.exec(`INSERT INTO run_actor_profiles (owner, actor_id, sealed, updated_at) VALUES ('user:u', 'act_a', 'x', 1)`);
            const out = await db.migrate({ dir: MIGRATIONS, log: quiet, windowDays: 0 });
            // The held migration first, then whatever is numbered after it (none today).
            assert.deepEqual(out.applied.map((m) => m.name), FROM.map((f) => f.replace(/^\d+_|\.sql$/g, '')));
            assert.equal(out.applied[0].name, 'actor_profile_held');
            assert.deepEqual(out.held, []);
            assert.equal((await heldColumn(db)).data_type, 'text');
            const row = await db.one(`SELECT sealed, held FROM run_actor_profiles WHERE owner = 'user:u'`);
            assert.deepEqual({ ...row }, { sealed: 'x', held: null }, 'an existing profile keeps its copy, held empty');
            const again = await db.migrate({ dir: MIGRATIONS, log: quiet, windowDays: 0 });
            assert.deepEqual(again.applied, [], 'a second boot applies nothing');
        } finally { await db.close().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); }
    });

    await check('fresh: an empty database takes every migration, the held column included', async () => {
        const db = createDb({ pglite: true, service: 'run-test', log: quiet });
        try {
            const out = await db.migrate({ dir: MIGRATIONS, log: quiet, windowDays: 0 });
            assert.equal(out.applied.length, files.length);
            assert.equal((await heldColumn(db)).data_type, 'text');
        } finally { await db.close().catch(() => {}); }
    });
    done();
})();
