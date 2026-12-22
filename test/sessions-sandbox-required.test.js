'use strict';
// A desk on someone else's machine needs that machine to sandbox every desk (Bot's shared). Run never places a
// session on a host that does not say so, never stands the person's own computer in for it, and two sessions on one
// sandboxed host get two desks of their own.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const BARE = ids.newId('device'), HOME = ids.newId('device'), OWN = ids.newId('device'), SAND = ids.newId('device');
    const state = {
        browser: [
            { machine_id: BARE, trust: 'first-party', online: true, free: 5, max_browser_desks: 5 },
            { machine_id: HOME, trust: 'community', shared: false, online: true, free: 5, max_browser_desks: 5 },
            { machine_id: OWN, trust: 'user-owned', shared: false, online: true, free: 2, max_browser_desks: 2 },
        ],
        desktop: [{ machine_id: BARE, trust: 'first-party', online: true, free: 1, kinds: ['desktop'] }],
    };
    const leases = [];
    const desks = {
        enabled: true,
        async hosts(_subject, kind = 'browser') { return state[kind].map((h) => ({ ...h })); },
        async lease(machine, _subject, body) { leases.push({ machine, ...body }); return { machine_id: machine, ...body, shared: true }; },
        async get(machine, desk) { return leases.find((l) => l.machine === machine && l.desk === desk) || null; },
        async end() { return { ended: true }; },
        async act() { return null; },
    };
    const t = await boot({ appOpts: { desks } });
    const { sessions } = t.app.locals;
    const ada = ids.newId('user');
    const as = { token: t.network.signUser({ subject: ada }) };
    const open = async (body) => {
        const r = await t.call('POST', '/api/v1/sessions', { ...as, body });
        assert.equal(r.status, 201, r.text);
        return r.json.id;
    };
    const read = async (id) => (await t.call('GET', '/api/v1/sessions/' + id, as)).json;
    const later = async () => { t.clock.offset += 6000; await sessions.tick(); };   // past the five-second host list

    try {
        assert.equal((await t.call('PUT', '/api/v1/me/placement', { ...as, body: { community: true } })).status, 200);

        let a, b, desk;
        await check('hosts that do not sandbox their desks are skipped, and the own computer is not used instead', async () => {
            a = await open({ kind: 'browser' });
            desk = await open({ kind: 'desktop' });
            await sessions.tick();
            for (const id of [a, desk]) assert.equal((await read(id)).state, 'placing');
            assert.deepEqual(leases, [], 'no desk was leased anywhere');
            for (const m of [BARE, HOME]) assert.ok(t.logs.some((l) => l.includes(m) && l.includes('does not sandbox')), m);
        });

        await check('two sessions on one sandboxed host get two desks of their own', async () => {
            state.browser.push({ machine_id: SAND, trust: 'first-party', shared: true, online: true, free: 2, max_browser_desks: 2 });
            await later();
            b = await open({ kind: 'browser' });
            await sessions.tick();
            const [sa, sb] = [await read(a), await read(b)];
            assert.deepEqual([sa.state, sa.placement.machine, sb.state, sb.placement.machine], ['running', SAND, 'running', SAND]);
            assert.notEqual(sa.placement.desk, sb.placement.desk);
            for (const s of [sa, sb]) assert.ok(s.placement.reasons.includes('each desk there runs in its own sandbox'));
            assert.deepEqual(leases.map((l) => [l.machine, l.session, l.kind]), [[SAND, a, 'browser'], [SAND, b, 'browser']]);
        });

        await check('a desktop with no sandboxed host ends unplaceable, never a browser host or the own computer', async () => {
            t.clock.offset += 3600 * 1000;
            await sessions.tick();
            const gone = await read(desk);
            assert.deepEqual([gone.state, gone.end.reason], ['ended', 'unplaceable']);
            assert.ok(!leases.some((l) => l.session === desk), 'the desktop was never leased');
        });
    } finally { await t.close(); }
})().then(done).catch((e) => { console.error(e); process.exit(1); });
