'use strict';
// The held-restore migration (run_actor_profiles.held) upgrades a database that already has every other migration
// main carries, and builds a fresh one: its number is its own and comes after the rest (openvibe-sdk migrate refuses
// two migrations with one number, and one older than an applied migration).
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

async function heldColumn(db) {
    return db.maybe(`SELECT data_type FROM information_schema.columns WHERE table_name = 'run_actor_profiles' AND column_name = 'held'`);
}

(async () => {
    await check('every migration has a number of its own, and the held migration is numbered after every other', async () => {
        const ids = files.map((f) => (/^(\d{4,})_/.exec(f) || [])[1]);
        assert.ok(ids.every(Boolean), 'every file is NNNN_name.sql');
        const twice = ids.filter((id, i) => ids.indexOf(id) !== i);
        assert.deepEqual(twice, [], `numbers used twice: ${twice.join(', ')}`);
        assert.equal(HELD.length, 1, 'one actor_profile_held migration');
        const held = Number(/^(\d+)_/.exec(HELD[0])[1]);
        const before = files.filter((f) => f !== HELD[0]).map((f) => Number(/^(\d+)_/.exec(f)[1]));
        assert.ok(before.every((n) => n < held), `${HELD[0]} comes after ${Math.max(...before)}`);
    });

    await check('upgrade: a database at every other migration takes the held migration, nothing else', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-mig-'));
        const db = createDb({ pglite: true, service: 'run-test', log: quiet });
        try {
            for (const f of files) if (!HELD.includes(f)) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f));
            await db.migrate({ dir, log: quiet, windowDays: 0 });
            assert.equal(await heldColumn(db), null, 'the existing database has no held column yet');
            await db.exec(`INSERT INTO run_actor_profiles (owner, actor_id, sealed, updated_at) VALUES ('user:u', 'act_a', 'x', 1)`);
            const out = await db.migrate({ dir: MIGRATIONS, log: quiet, windowDays: 0 });
            assert.deepEqual(out.applied.map((m) => m.name), ['actor_profile_held']);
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
