'use strict';

// A kept browser moves between a desk host that carries tab data (sessionStorage) and one on an older Link that
// leaves the category out of its export. The newer work from the older host is saved, the tab data it cannot carry is
// kept from the earlier save, the owner is told which category was kept, and sign-out still clears it. Desk hosts are
// mocks; this is not a running-session migration.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const subject = ids.newId('user');
    const owner = 'user:' + subject;
    const actor = 'act_01JZ0000000000000000000005';
    const other = 'act_01JZ0000000000000000000006';
    const fresh = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W3A';
    const old = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W3B';
    const machines = new Map([[fresh, new Map()], [old, new Map()]]);
    const imported = [];
    const desks = {
        enabled: true,
        async hosts() { return [fresh, old].map(machine_id => ({ machine_id, trust: 'user-owned', shared: false, online: true, free: 2, max_browser_desks: 2 })); },
        async lease(machine, caller, body) { machines.get(machine).set(body.desk, { cookies: [], origins: [] }); return { desk: body.desk, session: body.session }; },
        async get(machine, desk) { return machines.get(machine).get(desk) || null; },
        async end(machine, desk) { return machines.get(machine).delete(desk); },
        async act(machine, desk, caller, command) {
            const { action, profile, site } = command.value;
            const live = machines.get(machine).get(desk);
            if (action === 'profile_import') {
                imported.push([machine, structuredClone(profile)]);
                const copy = structuredClone(profile);
                if (machine === old) delete copy.session_origins; // an older Link ignores what it does not know
                machines.get(machine).set(desk, copy);
                return { result: 'ack', data: { done: true } };
            }
            if (action === 'profile_sign_out') {
                live.cookies = live.cookies.filter(c => c.domain.replace(/^\./, '') !== site);
                live.origins = live.origins.filter(o => new URL(o.origin).hostname !== site);
                return { result: 'ack', data: { done: true } };
            }
            assert.equal(action, 'profile_export');
            return { result: 'ack', data: structuredClone(live) };
        },
    };
    const t = await boot({ appOpts: { desks, computeAdapters: {} } });
    const sessions = t.app.locals.sessions;
    const ownerAuth = { token: t.network.signUser({ subject }) };
    async function open(machine, who = actor) {
        const { row } = await sessions.create(owner, 'service:actor', { kind: 'browser', machine }, { template: 'kept-browser', actor: who });
        await sessions.tick();
        const running = await sessions.get(row.id);
        assert.deepEqual([running.state, running.machine], ['running', machine]);
        return running;
    }
    const live = (row) => machines.get(row.machine).get(row.desk);
    const tab = [{ origin: 'https://a.example', entries: [['draft', 'half-written reply']] }];

    try {
        await check('work from a host without tab data is saved, the earlier tab data is kept and the owner is told', async () => {
            const first = await open(fresh);
            Object.assign(live(first), { cookies: [{ name: 'login', value: 'fixture', domain: '.a.example', path: '/' }],
                origins: [{ origin: 'https://a.example', entries: [['theme', 'dark']] }], session_origins: tab });
            const ended = await sessions.finish(first, 'ended');
            assert.equal(ended.end_detail, null, 'a host that carries every category says nothing');

            const second = await open(old);
            assert.deepEqual(imported.at(-1)[1].session_origins, tab, 'Run offered the tab data to the older host');
            assert.equal(live(second).session_origins, undefined);
            live(second).origins = [{ origin: 'https://a.example', entries: [['theme', 'light']] }];
            const saved = await t.call('POST', '/api/v1/sessions/' + second.id + '/profile/save', ownerAuth);
            assert.equal(saved.status, 200, saved.text);
            assert.deepEqual(saved.json, { saved: true, kept: ['tab data'] });
            const sites = await t.call('GET', '/api/v1/actor-profiles/' + actor + '/sites', ownerAuth);
            assert.deepEqual(sites.json, { sites: ['a.example'], kept: ['tab data'] });
            const done = await sessions.finish(await sessions.get(second.id), 'ended');
            assert.equal(sessions.present(done).end.detail, 'This computer does not carry tab data, so the earlier saved copy is kept.');

            await open(fresh).then(row => sessions.finish(row, 'ended'));
            const back = imported.at(-1)[1];
            assert.deepEqual(back.origins, [{ origin: 'https://a.example', entries: [['theme', 'light']] }], 'the latest work came back');
            assert.deepEqual(back.session_origins, tab, 'the tab data the older host could not carry came back');
        });

        await check('an empty tab data list clears it; another Actor never receives it', async () => {
            const row = await open(fresh);
            live(row).session_origins = [];
            const ended = await sessions.finish(row, 'ended');
            assert.equal(ended.end_detail, null);
            await open(old).then(r => sessions.finish(r, 'ended'));
            assert.deepEqual(imported.at(-1)[1].session_origins, [], 'a cleared list stays cleared');
            await open(fresh, other).then(r => sessions.finish(r, 'ended'));
            assert.deepEqual(imported.at(-1)[1], { cookies: [], origins: [] }, 'nothing crosses to another Actor');
        });

        await check('signing out of a site on the older host also clears its kept tab data', async () => {
            const row = await open(fresh);
            live(row).session_origins = tab;
            await sessions.finish(row, 'ended');
            const second = await open(old);
            const out = await sessions.signOut(owner, actor, 'a.example');
            assert.deepEqual(out.sites, []);
            await sessions.finish(await sessions.get(second.id), 'ended');
            await open(fresh).then(r => sessions.finish(r, 'ended'));
            assert.deepEqual(imported.at(-1)[1].session_origins, [], 'no tab data of the signed-out site is restored');
        });
    } finally { await t.close(); }
})().then(done).catch(error => { console.error(error); process.exitCode = 1; });
