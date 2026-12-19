'use strict';

// An orderly end on A followed by a newly created kept browser on B. The
// normal Run service handles placement and persistence; desk hosts are mocks.
// This is not a running-session migration, a real browser, or a machine sleep test.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const subject = ids.newId('user');
    const owner = 'user:' + subject;
    const actor = 'act_01JZ0000000000000000000003';
    const a = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
    const b = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2B';
    const machines = new Map([[a, new Map()], [b, new Map()]]);
    const calls = [];
    const blank = () => ({ cookies: [], origins: [] });
    const preferences = { cookies: [], origins: [{ origin: 'https://prefs.example.test', entries: [['theme', 'dark'], ['sort', 'recent']] }] };
    const desks = {
        enabled: true,
        async hosts(caller, kind) {
            assert.equal(caller, subject);
            assert.equal(kind, 'browser');
            return [a, b].map(machine_id => ({ machine_id, trust: 'user-owned', shared: false, online: true, free: 2, max_browser_desks: 2 }));
        },
        async lease(machine, caller, body) {
            assert.equal(caller, subject);
            machines.get(machine).set(body.desk, { session: body.session, profile: blank() });
            calls.push(['lease', machine, body.desk]);
            return { desk: body.desk, session: body.session };
        },
        async get(machine, desk) { return machines.get(machine).get(desk) || null; },
        async end(machine, desk, caller) {
            assert.equal(caller, subject);
            calls.push(['release', machine, desk]);
            return machines.get(machine).delete(desk);
        },
        async act(machine, desk, caller, command) {
            assert.equal(caller, subject);
            assert.equal(command.kind, 'browser');
            const liveDesk = machines.get(machine).get(desk);
            assert.ok(liveDesk);
            const { action, profile } = command.value;
            calls.push([action, machine, desk]);
            if (action === 'profile_import') {
                liveDesk.profile = structuredClone(profile);
                return { result: 'ack', data: { done: true } };
            }
            assert.equal(action, 'profile_export');
            return { result: 'ack', data: structuredClone(liveDesk.profile) };
        },
    };
    const t = await boot({ appOpts: { desks, computeAdapters: {}, now: () => Date.UTC(2026, 11, 19) } });
    const sessions = t.app.locals.sessions;
    async function open(machine) {
        const { row } = await sessions.create(owner, 'service:actor', { kind: 'browser', machine }, { template: 'kept-browser', actor });
        await sessions.tick();
        const running = await sessions.get(row.id);
        assert.deepEqual([running.state, running.machine, running.owner, running.actor_id], ['running', machine, owner, actor]);
        return running;
    }

    try {
        await check('a new kept desk on host B restores the same owner’s browser preferences saved on host A', async () => {
            const first = await open(a);
            assert.deepEqual(machines.get(a).get(first.desk).profile, blank());
            machines.get(a).get(first.desk).profile = structuredClone(preferences);
            const ended = await sessions.finish(first, 'ended');
            assert.equal(ended.state, 'ended');
            assert.equal(machines.get(a).size, 0, 'old desk released before reopening');
            assert.equal(machines.get(b).size, 0, 'second host has no local browser data');

            const next = await open(b);
            assert.notEqual(next.id, first.id, 'reopening creates a different session');
            assert.notEqual(next.desk, first.desk, 'reopening uses a separate desk');
            assert.deepEqual(machines.get(b).get(next.desk).profile, preferences, 'Run restored the preferences on the other host');
            assert.deepEqual(calls, [
                ['lease', a, first.desk], ['profile_import', a, first.desk],
                ['profile_export', a, first.desk], ['release', a, first.desk],
                ['lease', b, next.desk], ['profile_import', b, next.desk],
            ], 'save and release on A precede placement and restore on B');
            await sessions.finish(next, 'ended');
        });
    } finally { await t.close(); }
})().then(done).catch(error => { console.error(error); process.exitCode = 1; });
