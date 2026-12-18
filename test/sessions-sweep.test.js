'use strict';
// A full page of waiting sessions must not indefinitely hide a later desk's TTL or usage.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers/app');
const store = require('../server/sessions/store');

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

async function until(fn, label) {
    const stop = Date.now() + 8000;
    do {
        if (await fn()) return;
        await new Promise(r => setTimeout(r, 10));
    } while (Date.now() < stop);
    assert.fail(label);
}

async function billedSeconds(db, id) {
    const rows = await db.many('SELECT envelope FROM run_usage_outbox ORDER BY id');
    return rows.map(r => typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope)
        .filter(reading => reading.id.startsWith(`run:${id}:`))
        .reduce((total, reading) => total + reading.quantity, 0);
}

(async () => {
    const seen = [], released = [], checked = [];
    const desks = {
        enabled: true, status: () => ({ enabled: true }),
        async hosts(subject) { seen.push(subject); return []; },
        async end(machine, desk) { released.push(desk); return { ended: true, stopped: true }; },
        async get(machine, desk) { checked.push(desk); return { machine, desk }; },
    };
    let now = Date.UTC(2026, 11, 18, 12);
    const t = await boot({ appOpts: { desks, now: () => now } });
    try {
        const sessions = t.app.locals.sessions;
        // Same creation millisecond across page boundaries; distinct people with one session each.
        const prefix = 'ses_' + ids.ulid().slice(0, 23);
        const at = now - 125_000;
        const row = (index, created = at) => ({
            id: prefix + String(index).padStart(3, '0'), owner: 'user:' + ids.newId('user'),
            kind: 'browser', state: 'placing', width: 1280, height: 800, ttl_s: 3600, idle_s: 900,
            created_at: created, updated_at: created, request_digest: 'example', reasons: [],
        });
        const running = (i) => ({
            ...row(i), state: 'running', machine: ids.newId('device'), trust: 'user-owned',
            desk: 'desk-' + i, started_at: at, last_used_at: at, lease_checked_at: now,
        });
        const expired = { ...running(200), ttl_s: 130 }, live = running(201);
        const waiting = Array.from({ length: 200 }, (_, i) => row(i));
        await t.db.tx(async db => {
            for (const entry of [...waiting, expired, live]) await store.insert(db, entry);
        });

        await sessions.tick();
        assert.equal(seen.length, 200, 'one tick does not fan out beyond the page');
        assert.deepEqual(released, []);
        assert.deepEqual(checked, []);

        // New arrivals do not stretch the current sweep. Earlier rows remain open.
        now += 35_000;
        const newcomer = row(202, now);
        await store.insert(t.db, newcomer);
        await sessions.tick();
        assert.equal((await sessions.get(expired.id)).end_reason, 'ttl');
        assert.deepEqual(released, [expired.desk]);
        assert.equal(await billedSeconds(t.db, expired.id), 130, 'a late visit never bills beyond the TTL');
        assert.deepEqual(checked, [live.desk]);
        assert.ok((await sessions.get(live.id)).metered_minutes >= 2);
        assert.equal(seen.length, 200, 'no repeat or newly arrived host lookups during the tail');

        // The next sweep revisits the head and, after an earlier row ends, still reaches the newcomer.
        await sessions.tick();
        assert.equal(seen.length, 400);
        await sessions.finish(await sessions.get(waiting[199].id), 'ended');
        await sessions.tick();
        assert.equal(seen.at(-1), newcomer.owner.slice(5));
        assert.deepEqual(released, [expired.desk], 'the retired desk is not released twice');
        console.log('bounded session sweeps cover TTL, lease checks, metering, cursor removal and new arrivals');
    } finally { await t.close(); }

    // Tick once while nothing is due and let its first placement block. A second scheduled pulse
    // must release expired desks and renew the healthy desk before the placement is allowed back.
    const entered = deferred();
    const unblock = deferred();
    const freed = [];
    const renewed = [];
    let now2 = Date.UTC(2026, 11, 18, 13);
    const t2 = await boot({ appOpts: {
        now: () => now2,
        desks: {
            enabled: true,
            status: () => ({ enabled: true }),
            async hosts() { entered.resolve(); await unblock.promise; return []; },
            async end(machine, desk) { freed.push(desk); return { ended: true, stopped: true }; },
            async get(machine, desk) { renewed.push(desk); return { machine, desk }; },
        },
    } });
    let slow, pulse;
    try {
        const sessions = t2.app.locals.sessions;
        const prefix = 'ses_' + ids.ulid().slice(0, 23);
        const row = (i, extra = {}) => ({
            id: prefix + String(i).padStart(3, '0'), owner: 'user:' + ids.newId('user'),
            kind: 'browser', state: 'placing', width: 1280, height: 800, ttl_s: 3600, idle_s: 900,
            created_at: now2 - 90_000, updated_at: now2 - 90_000, request_digest: 'example', reasons: [], ...extra,
        });
        const running = (i, extra = {}) => row(i, {
            state: 'running', machine: ids.newId('device'), trust: 'user-owned', desk: 'desk-sweep-' + i,
            started_at: now2 - 75_000, last_used_at: now2 - 29_000, lease_checked_at: now2, ...extra,
        });
        const placing = row(1);
        const ttl = running(2, { created_at: now2 - 59_000, started_at: now2 - 39_000, ttl_s: 60 });
        const idle = running(3, { idle_s: 60, last_used_at: now2 - 59_000 });
        const lease = running(4, { lease_checked_at: now2 - 29_000 });
        await t2.db.tx(async db => { for (const entry of [placing, ttl, idle, lease]) await store.insert(db, entry); });
        slow = sessions.tick();
        // The time budget is injected, not a sleep. Only the test's bounded wait is real time.
        let atPlacement = false;
        entered.promise.then(() => { atPlacement = true; });
        await until(() => atPlacement, 'the first placement starts');
        assert.deepEqual(freed, []);
        assert.deepEqual(renewed, []);
        now2 += 6_000;
        pulse = sessions.tick();
        try {
            await until(async () => (await sessions.get(ttl.id)).state === 'ended'
                && (await sessions.get(idle.id)).state === 'ended'
                && (await sessions.get(lease.id)).lease_checked_at === now2,
            'the due lanes must finish while placement is blocked');
        } catch (e) { e.message += `; Run logs: ${t2.logs.join(' | ')}`; throw e; }
        assert.equal((await sessions.get(ttl.id)).end_reason, 'ttl');
        assert.equal((await sessions.get(idle.id)).end_reason, 'idle');
        assert.deepEqual(freed.sort(), [ttl.desk, idle.desk].sort());
        assert.deepEqual(renewed, [lease.desk]);
        assert.equal(await billedSeconds(t2.db, ttl.id), 40, 'TTL bills only between start and the scheduled end');
        assert.equal(await billedSeconds(t2.db, idle.id), 76, 'idle bills only until the inactivity deadline');
        assert.equal(sessions.present(await sessions.get(idle.id)).usage.desk_seconds, 76, 'reported usage matches the billed seconds');
        console.log('expiry and renewal make progress during blocked placement, and usage stops at expiry');
    } finally {
        unblock.resolve();
        await Promise.allSettled([slow, pulse]);
        await t2.close();
    }
})().catch(e => { console.error(e); process.exit(1); });
