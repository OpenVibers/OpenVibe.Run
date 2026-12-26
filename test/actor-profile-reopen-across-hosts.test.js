'use strict';

// Reopen a kept browser on B after orderly shutdown or loss of A. The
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
            // A session that names its machine also reads the desktop list, where a machine of the same name would be
            // (plan 282). A and B lend browsers only, so Bot lists neither for desktops.
            assert.ok(kind === 'browser' || kind === 'desktop', `unexpected host list kind ${kind}`);
            if (kind === 'desktop') return [];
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
    let now = Date.UTC(2026, 11, 19);
    const t = await boot({ appOpts: { desks, computeAdapters: {}, now: () => now } });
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

        await check('after host loss a new kept desk restores only the saved profile and the owner sees why the old one ended', async () => {
            const recoveryActor = 'act_01JZ0000000000000000000004';
            const ownerAuth = { token: t.network.signUser({ subject }) };
            const actorAuth = {
                token: t.network.signService({ sub: 'svc:actor', cap: ['run.session.create'] }),
                headers: { 'X-OV-Subject': subject },
            };
            async function request(method, path, { as = ownerAuth, body, status = 200 } = {}) {
                const r = await t.call(method, '/api/v1' + path, { ...as, body });
                assert.equal(r.status, status, method + ' ' + path + ': ' + r.text);
                return r.json;
            }
            const read = (id) => request('GET', '/sessions/' + id);
            async function create(machine) {
                const allocated = await request('POST', '/sessions?template=kept-browser&actor=' + recoveryActor,
                    { as: actorAuth, body: { kind: 'browser', machine }, status: 201 });
                await sessions.tick();
                const running = await read(allocated.id);
                assert.deepEqual([running.state, running.placement.machine, running.placement.trust],
                    ['running', machine, 'user-owned']);
                return running;
            }
            const lost = await create(a);
            const oldDesk = lost.placement.desk;
            const local = machines.get(a).get(oldDesk);
            assert.deepEqual(local.profile, blank());
            local.profile = structuredClone(preferences);
            now += 31_000;
            await sessions.tick();
            assert.deepEqual(calls.at(-1), ['profile_export', a, oldDesk], 'lease check saved a profile while A was reachable');
            local.profile.origins[0].entries.push(['draft', 'unsaved local change']);
            machines.get(a).delete(oldDesk);
            const preLoss = calls.length;
            now += 31_000;
            await sessions.tick();

            const ended = await read(lost.id);
            assert.deepEqual([ended.state, ended.end.reason], ['ended', 'host_lost']);
            assert.deepEqual(calls.slice(preLoss), [], 'no export or release can be attempted on the absent desk');
            assert.deepEqual((await request('GET', '/sessions')).sessions, [], 'no session restarts without a fresh request');

            const resumed = await create(b);
            const newDesk = resumed.placement.desk;
            assert.notEqual(resumed.id, lost.id);
            assert.notEqual(newDesk, oldDesk);
            assert.deepEqual(calls.slice(preLoss), [['lease', b, newDesk], ['profile_import', b, newDesk]]);
            assert.deepEqual(machines.get(b).get(newDesk).profile, preferences, 'only the saved snapshot crosses hosts');
            assert.equal((await read(lost.id)).end.reason, 'host_lost', 'the old session remains closed');
            await request('POST', '/sessions/' + resumed.id + '/end');
        });
    } finally { await t.close(); }
})().then(done).catch(error => { console.error(error); process.exitCode = 1; });
