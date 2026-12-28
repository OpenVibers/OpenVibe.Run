'use strict';
// The rental release tries migration must apply to a database that has already run every migration numbered below it
// (production has run main's), and no other migration may carry its number: the SDK refuses a migration numbered below
// one already applied, so a taken or lower number stops the boot.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDb } = require('openvibe-sdk/db');
const { MIGRATIONS } = require('../server/db');
const { check, done } = require('./helpers/app');

(async () => {
    const quiet = { log() {}, info() {}, warn() {}, error() {} };

    await check('the rental release tries migration has a number of its own and applies after every migration below it', async () => {
        const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
        const mine = files.filter((f) => f.endsWith('_compute_release_attempts.sql'));
        assert.equal(mine.length, 1, 'one rental release tries migration');
        const num = (f) => Number(f.split('_')[0]);
        assert.deepEqual(files.filter((f) => f !== mine[0] && num(f) === num(mine[0])), [], 'no other migration has its number');
        const earlier = fs.mkdtempSync(path.join(os.tmpdir(), 'run-migrations-'));
        const db = createDb({ pglite: true, service: 'run-test', log: quiet });
        try {
            // Only the migrations numbered below this one were applied before it, and only it is applied now: a
            // migration added after it is neither "already applied" nor part of this check.
            for (const f of files) if (num(f) < num(mine[0])) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(earlier, f));
            await db.migrate({ dir: earlier, log: quiet });
            fs.copyFileSync(path.join(MIGRATIONS, mine[0]), path.join(earlier, mine[0]));
            const out = await db.migrate({ dir: earlier, log: quiet });
            assert.deepEqual(out.applied.map((m) => `${m.id}_${m.name}.sql`), mine, 'only this migration is new, and it applies');
            const col = await db.maybe("SELECT data_type, column_default, is_nullable FROM information_schema.columns WHERE table_name = 'run_compute_rentals' AND column_name = 'release_attempts'");
            assert.equal(col?.data_type, 'integer');
            assert.equal(col.is_nullable, 'NO');
            assert.equal(String(col.column_default), '0');
        } finally {
            await db.close().catch(() => {});
            fs.rmSync(earlier, { recursive: true, force: true });
        }
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
