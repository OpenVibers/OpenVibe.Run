'use strict';
/**
 * A migrated database for one test run (ADR-035).
 *
 *   store 'pglite' (the default): real PostgreSQL in-process, migrated.
 *   store 'pg': the production-shaped containers (openvibe-sdk scripts/test-services.sh up), when
 *     OV_TEST_PG_URL and OV_TEST_PG_DIRECT_URL are set. The run gets its own roles and schema.
 *
 *   TIPS-style: RUN_TEST_STORE=pg runs every test file on the containers instead of PGlite.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');
const { createTestDb } = require('openvibe-sdk/testing');
const { MIGRATIONS } = require('../../server/db');

// The SDK snapshot cache migrates with the default 7-day N-1 window, which holds contract migrations.
// Run has none today (every migration is expand, so windowDays cannot bite); if one lands, this guard
// falls back to the direct migrate below (windowDays: 0) instead of silently testing a held schema.
const hasContractMigration = fs.readdirSync(MIGRATIONS).some((f) => f.endsWith('.sql') && /--\s*phase:\s*contract/.test(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8')));

const quiet = { log() {}, warn() {}, error: (...a) => console.error(...a) };
const pgAvailable = () => !!(process.env.OV_TEST_PG_URL && process.env.OV_TEST_PG_DIRECT_URL);

async function testDb({ store = process.env.RUN_TEST_STORE || 'pglite', max = 4 } = {}) {
    if (store !== 'pg') {
        if (!hasContractMigration) {
            // Disk-snapshot reuse (openvibe-sdk/testing): the first boot migrates, later boots in this and
            // every later process load the snapshot instead of re-running all migrations (MU-T1).
            // Pass the selected store explicitly: createTestDb otherwise falls back to the ambient
            // OV_TEST_STORE, so OV_TEST_STORE=pg overrides both an explicit PGlite boot here and
            // RUN_TEST_STORE=pglite (which selected this branch) and fails without container URLs.
            const td = await createTestDb({ migrations: MIGRATIONS, store: 'pglite', service: 'run-test', log: quiet });
            return { db: td.db, store: 'pglite', close: () => td.close().catch(() => {}) };
        }
        const db = createDb({ pglite: true, service: 'run-test', log: quiet });
        try {
            await db.migrate({ dir: MIGRATIONS, log: quiet, windowDays: 0 });
        } catch (err) {
            // A failed migration must not leak the opened PGlite instance.
            await db.close().catch(() => {});
            throw err;
        }
        return { db, store: 'pglite', close: () => db.close().catch(() => {}) };
    }
    if (!pgAvailable()) throw new Error('store pg needs OV_TEST_PG_URL and OV_TEST_PG_DIRECT_URL (openvibe-sdk scripts/test-services.sh up)');
    const name = `run_t${process.pid}_${crypto.randomBytes(4).toString('hex')}`;
    const owner = `${name}_owner`;
    const pw = crypto.randomBytes(16).toString('hex');
    const su = createDb({ url: process.env.OV_TEST_PG_DIRECT_URL, service: 'run-test-admin', max: 1, log: quiet });
    const ddl = async (stmt) => {
        for (let i = 0; ; i++) {
            try { return await su.query(stmt); } catch (err) { if (err.code !== 'XX000' || i >= 5) throw err; await new Promise((ok) => setTimeout(ok, 100 * (i + 1))); }
        }
    };
    async function drop() {
        try {
            await su.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = ANY($1)', [[name, owner]]);
            for (let i = 0; i < 100; i++) {
                const left = await su.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = ANY($1)', [[name, owner]]);
                if (!Number(left.rows[0].n)) break;
                await new Promise((ok) => setTimeout(ok, 50));
            }
            await ddl(`DROP SCHEMA IF EXISTS ${name} CASCADE`);
            for (const r of [name, owner]) { await ddl(`DROP OWNED BY ${r}`); await ddl(`DROP ROLE ${r}`); }
        } finally { await su.close(); }
    }
    let db;
    try {
    const database = await su.value('SELECT current_database()');
    // Catalog DDL races other test files' catalog writes ('tuple concurrently updated', XX000): the files run in
    // parallel and every one GRANTs CONNECT on the same database row. Retry it a few times, in setup as in drop
    // (Run's pin PR #323 failed in setup, 11-16; Bot #486 did the same).
    for (const stmt of [
        `CREATE ROLE ${owner} LOGIN PASSWORD '${pw}'`,
        `CREATE ROLE ${name} LOGIN PASSWORD '${pw}'`,
        `GRANT CONNECT ON DATABASE ${database} TO ${owner}, ${name}`,
        `CREATE SCHEMA ${name} AUTHORIZATION ${owner}`,
        `ALTER ROLE ${owner} SET search_path = ${name}`,
        `ALTER ROLE ${name} SET search_path = ${name}`,
        `ALTER ROLE ${name} SET statement_timeout = '15s'`,
        `ALTER ROLE ${name} SET lock_timeout = '5s'`,
        `GRANT USAGE ON SCHEMA ${name} TO ${name}`,
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA ${name} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${name}`,
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${owner} IN SCHEMA ${name} GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${name}`,
    ]) await ddl(stmt);
    const as = (url, user) => { const u = new URL(url); u.username = user; u.password = pw; return u.toString(); };
        const ownerDb = createDb({ url: as(process.env.OV_TEST_PG_DIRECT_URL, owner), service: 'run-test-migrate', max: 1, log: quiet });
        try { await ownerDb.migrate({ dir: MIGRATIONS, log: quiet, windowDays: 0 }); } finally { await ownerDb.close(); }
        db = createDb({ url: as(process.env.OV_TEST_PG_URL, name), service: 'run-test', max, log: quiet });
    } catch (e) { await drop().catch(() => {}); throw e; }
    return {
        db, store: 'postgresql', schema: name,
        open: (o = {}) => createDb({ url: as(process.env.OV_TEST_PG_URL, name), service: 'run-test', max, log: quiet, ...o }),
        async close() { await db.close().catch(() => {}); await drop(); },
    };
}

module.exports = { testDb, pgAvailable };
