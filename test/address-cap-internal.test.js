'use strict';
/**
 * The per-address cap on /api/v1 (240 a minute) counts callers from outside, not OpenVibe's own services on this host
 * (12-11): Codes calls Run directly on loopback, all services from one address, and a person's coding task was refused
 * "run.rate_limited" while the others were busy. A direct loopback call (no proxy header) is not counted; the same call
 * relayed by nginx (X-Forwarded-For) still is.
 *
 *   node test/address-cap-internal.test.js
 */
const assert = require('assert');
const { testDb } = require('./helpers/db');
const { boot } = require('./helpers/app');

(async () => {
    const d = await testDb();
    const t = await boot({ db: d.db });
    try {
        const hit = (headers = {}) => fetch(`${t.base}/api/v1/jobs/job_01JZ0000000000000000000ZZZ`, { headers }).then((r) => r.status);
        const direct = [];
        for (let i = 0; i < 250; i += 25) direct.push(...await Promise.all(Array.from({ length: 25 }, () => hit())));
        assert.ok(direct.every((s) => s !== 429), `a service on this host is never capped by address (${direct.filter((s) => s === 429).length} refused)`);

        const relayed = [];
        for (let i = 0; i < 250; i += 25) relayed.push(...await Promise.all(Array.from({ length: 25 }, () => hit({ 'X-Forwarded-For': '203.0.113.9' }))));
        assert.ok(relayed.filter((s) => s === 429).length >= 10, `a caller from outside is still capped at 240 a minute (${relayed.filter((s) => s === 429).length} refused)`);
        console.log('  ✓ internal callers skip the address cap; outside callers keep it');
    } finally {
        await t.close();
        await d.close();
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
