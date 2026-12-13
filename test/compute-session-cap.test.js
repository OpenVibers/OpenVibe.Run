'use strict';
// 12-13 (the owner: paid rentals on with "$1 a session"): a per-session cap shortens a rental to what it may cost and
// refuses one that cannot run a minute within it. 0 keeps the old behaviour (the pool's runtime, the monthly cap only).
const assert = require('node:assert/strict');
const { testDb } = require('./helpers/db');
const { createBroker } = require('../server/compute/broker');
const { SCHEMA, DEFAULTS } = require('../server/compute/settings');

(async () => {
    const t = await testDb();
    const now = Date.UTC(2026, 11, 13);
    const pc = { managed: true, enabled: true, key: 'fake', monthly_cap: '10', session_cap: '0.2', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0', max_concurrent: 5, allowed_kinds: ['browser'] };
    const config = { compute: { enabled: true, dry_run: false, owner: 'alice', inventory: {}, pools: { p: { kind: 'browser', max_runtime_ms: 3600000 } }, providers: { baseten: pc } } };
    const q = (id) => ({ id, provider: 'baseten', currency: 'USD', hourly: 0.8, expires_at: now + 60000, billing_seconds: 1 });
    const b = createBroker({ db: t.db, config, desks: { enabled: false }, adapters: {}, now: () => now });
    try {
        assert.equal(DEFAULTS.session_cap, '0');
        assert.ok(SCHEMA.properties.session_cap && SCHEMA.required.includes('session_cap'));

        // $0.80 an hour under a $0.20 cap: 15 minutes, less the deletion quantum and one billing second.
        const one = await b.reserve('p', q('q1'));
        assert.ok(one.rental, JSON.stringify(one));
        const row = await t.db.maybe('SELECT reserved_micros, deadline FROM run_compute_rentals WHERE id=$1', [one.rental.id]);
        assert.ok(BigInt(row.reserved_micros) <= 200000n, `reserved ${row.reserved_micros} under the $0.20 cap`);
        assert.equal(Number(row.deadline) - now, 900000 - 300000 - 1000, 'the rental is shortened to fit');

        // A cap that cannot buy one minute is refused before anything is reserved.
        pc.session_cap = '0.005';
        assert.match((await b.reserve('p', q('q2'))).reason, /per-session cap/);

        // 0 = no session cap: the pool's full hour.
        pc.session_cap = '0';
        const full = await b.reserve('p', q('q3'));
        assert.ok(full.rental);
        const fullRow = await t.db.maybe('SELECT deadline FROM run_compute_rentals WHERE id=$1', [full.rental.id]);
        assert.equal(Number(fullRow.deadline) - now, 3600000);
        console.log('per-session cap: shortens a rental to fit, refuses one that cannot run a minute, 0 means none: passed');
    } finally { await t.close(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
