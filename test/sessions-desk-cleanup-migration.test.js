'use strict';
// The desk cleanup tries migration must apply to a database that has already run every earlier migration (production
// has run main's). The SDK refuses a migration numbered below one already applied, so a lower number stops the boot.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDb } = require('openvibe-sdk/db');
const { MIGRATIONS } = require('../server/db');
const { check, done } = require('./helpers/app');

(async () => {
    const quiet = { log() {}, info() {}, warn() {}, error() {} };

    await check('the desk cleanup tries migration applies after every earlier migration has run', async () => {
        const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
        const mine = files.filter((f) => f.endsWith('_session_desk_cleanup_tries.sql'));
        assert.equal(mine.length, 1, 'one desk cleanup tries migration');
        const earlier = fs.mkdtempSync(path.join(os.tmpdir(), 'run-migrations-'));
        const db = createDb({ pglite: true, service: 'run-test', log: quiet });
        try {
            // Only the migrations numbered below this one were applied before it, and only those up to it are applied
            // now: a migration added after it is neither "already applied" nor part of this check.
            const num = (f) => Number(f.split('_')[0]);
            for (const f of files) if (num(f) < num(mine[0])) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(earlier, f));
            await db.migrate({ dir: earlier, log: quiet });
            fs.copyFileSync(path.join(MIGRATIONS, mine[0]), path.join(earlier, mine[0]));
            await db.migrate({ dir: earlier, log: quiet });
            const cols = (await db.many("SELECT column_name FROM information_schema.columns WHERE table_name = 'run_sessions' AND column_name LIKE 'desk_cleanup_%'")).map((r) => r.column_name).sort();
            assert.deepEqual(cols, ['desk_cleanup_after', 'desk_cleanup_attempts', 'desk_cleanup_failed_at']);
        } finally {
            await db.close().catch(() => {});
            fs.rmSync(earlier, { recursive: true, force: true });
        }
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
