'use strict';
// A release confirmed during a tick replaces the rental's reservation with that month's actual charge.
// Adding the charge to the tick's original reservations must not drain a healthy sibling.
const assert = require('node:assert/strict');
const { testDb } = require('./helpers/db');
const { createBroker } = require('../server/compute/broker');

(async () => {
    const t = await testDb();
    let now = Date.UTC(2026, 11, 17);
    const pc = { enabled: true, managed: true, allowed_kinds: ['browser'], max_concurrent: 2, key: 'stub', image: 'prepared',
        monthly_cap: '1.31', currency: 'USD', costs_bounded: true, extra_hourly: '0' };
    const config = { compute: { enabled: true, dry_run: false, providers: { stub: pc },
        inventory: { a: { pool: 'p' }, b: { pool: 'p' } }, pools: { p: { kind: 'browser', max_runtime_ms: 3600000 } } } };
    const released = [], drained = [];
    let unhealthy = null;
    const adapters = { stub: {
        provision: async (q) => ({ id: q.id }),
        release: async (id) => { released.push(id); },
        health: async (id) => {
            // Fail whichever machine the broker examines first, independent of SQL row order.
            if (!unhealthy) unhealthy = id;
            return { deleted: released.includes(id), state: unhealthy === id ? 'stopped' : 'running' };
        },
    } };
    const broker = createBroker({ db: t.db, config, desks: { enabled: false }, adapters, now: () => now });
    broker.attachJobs(async (id) => { drained.push(id); });
    try {
        for (const id of ['a', 'b']) {
            const p = await broker.provision('p', { id, provider: 'stub', currency: 'USD', hourly: 0.6, expires_at: now + 60000, billing_seconds: 1 });
            assert.ok(p.rental, JSON.stringify(p));
            await broker.bind(p.rental, id);
        }
        assert.equal((await broker.status()).budgets[0].committed_micros, '1300000', 'two 65-cent reservations fit');
        now += 1800000;
        await broker.tick();
        assert.deepEqual(drained, [unhealthy], 'healthy jobs keep running');
        assert.deepEqual(released, [unhealthy], 'only the unhealthy rental is released');
        assert.equal((await broker.status()).budgets[0].committed_micros, '950000', '30 cents settled plus 65 cents reserved');

        // Already settled charges must still count: 65 cents alone would fit under 94 cents.
        pc.monthly_cap = '0.94';
        await broker.tick();
        assert.deepEqual(released.slice().sort(), ['a', 'b']);
        assert.equal((await broker.status()).budgets[0].committed_micros, '600000', 'both settled, neither reserved');
        console.log('compute budget: a confirmed release replaces its reservation within the same pass: passed');
    } finally { await t.close(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
