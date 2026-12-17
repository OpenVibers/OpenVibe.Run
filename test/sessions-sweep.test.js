'use strict';
// A full page of waiting sessions must not indefinitely hide a later desk's TTL or usage.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers/app');
const store = require('../server/sessions/store');

(async () => {
    const seen = [], released = [], checked = [];
    const desks = {
        enabled: true, status: () => ({ enabled: true }),
        async hosts(subject) { seen.push(subject); return []; },
        async end(machine, desk) { released.push(desk); return { ended: true, stopped: true }; },
        async get(machine, desk) { checked.push(desk); return { machine, desk }; },
    };
    const t = await boot({ appOpts: { desks } });
    try {
        const sessions = t.app.locals.sessions;
        // Same creation millisecond across page boundaries; distinct people with one session each.
        const prefix = 'ses_' + ids.ulid().slice(0, 23);
        const at = Date.now() - 125_000;
        const row = (index, created = at) => ({
            id: prefix + String(index).padStart(3, '0'), owner: 'user:' + ids.newId('user'),
            kind: 'browser', state: 'placing', width: 1280, height: 800, ttl_s: 3600, idle_s: 900,
            created_at: created, updated_at: created, request_digest: 'example', reasons: [],
        });
        const running = (i) => ({
            ...row(i), state: 'running', machine: ids.newId('device'), trust: 'user-owned',
            desk: 'desk-' + i, started_at: at, last_used_at: at, lease_checked_at: at,
        });
        const expired = { ...running(200), ttl_s: 60 }, live = running(201);
        const waiting = Array.from({ length: 200 }, (_, i) => row(i));
        await t.db.tx(async db => {
            for (const entry of [...waiting, expired, live]) await store.insert(db, entry);
        });

        await sessions.tick();
        assert.equal(seen.length, 200, 'one tick does not fan out beyond the page');
        assert.deepEqual(released, []);
        assert.deepEqual(checked, []);

        // New arrivals do not stretch the current sweep. Earlier rows remain open.
        t.clock.offset += 6000;
        const newcomer = row(202, Date.now() + t.clock.offset);
        await store.insert(t.db, newcomer);
        await sessions.tick();
        assert.equal((await sessions.get(expired.id)).end_reason, 'ttl');
        assert.deepEqual(released, [expired.desk]);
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
})().catch(e => { console.error(e); process.exit(1); });
