'use strict';
// Plan 282: a session request names one of the person's machines by id, but people tell their machines apart by
// name. When the asked machine shares its name (case and extra spaces ignored) with another of the person's own
// machines, Run refuses instead of guessing: a 409 at the request, and a placing session that meets the clash later
// ends unplaceable before any desk is leased. A machine with its own name, and someone else's same-named host, are
// not affected.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const A = ids.newId('device'), B = ids.newId('device'), SOLO = ids.newId('device'), HOST = ids.newId('device');
    const own = (machine_id, name) => ({ machine_id, name, trust: 'user-owned', shared: false, online: true, free: 2, max_browser_desks: 2, kinds: ['browser'] });
    const state = { browser: [own(A, 'Laptop'), own(B, '  laptop '), own(SOLO, 'Desk PC'),
        { machine_id: HOST, trust: 'first-party', shared: true, online: true, free: 2, max_browser_desks: 2, limits: null }] };
    const leases = [];
    const desks = {
        enabled: true,
        async hosts(_subject, kind = 'browser') { return (state[kind] || []).map((h) => ({ ...h })); },
        async lease(machine, _subject, body) { leases.push({ machine, ...body }); return { machine_id: machine, ...body }; },
        async get(machine, desk) { return leases.find((l) => l.machine === machine && l.desk === desk) || null; },
        async end() { return { ended: true }; },
        async act() { return null; },
    };
    const t = await boot({ appOpts: { desks } });
    const { sessions } = t.app.locals;
    const ada = ids.newId('user');
    const as = { token: t.network.signUser({ subject: ada }) };
    const read = async (id) => (await t.call('GET', '/api/v1/sessions/' + id, as)).json;
    const later = async () => { t.clock.offset += 6000; await sessions.tick(); };   // past the five-second host list

    try {
        await check('a machine whose name another of yours shares is refused, and nothing is leased', async () => {
            for (const machine of [A, B]) {
                const r = await t.call('POST', '/api/v1/sessions', { ...as, body: { kind: 'browser', machine } });
                assert.equal(r.status, 409, r.text);
                assert.equal(r.json.code, 'run.session.machine_ambiguous');
                assert.match(r.json.detail, /^Two of your machines are named "[Ll]aptop". Rename one in OpenVibe.Link/);
            }
            assert.equal((await t.call('GET', '/api/v1/sessions?state=all', as)).json.sessions.length, 0, 'no session row was made');
            assert.deepEqual(leases, []);
        });

        await check('a machine with a name of its own still starts there', async () => {
            const r = await t.call('POST', '/api/v1/sessions', { ...as, body: { kind: 'browser', machine: SOLO } });
            assert.equal(r.status, 201, r.text);
            await sessions.tick();
            const s = await read(r.json.id);
            assert.deepEqual([s.state, s.placement.machine], ['running', SOLO]);
        });

        await check('a name that becomes shared while the session waits ends it unplaceable, never on either machine', async () => {
            state.browser = state.browser.map((h) => (h.machine_id === SOLO ? { ...h, free: 0 } : h));
            const SECOND = ids.newId('device');
            t.clock.offset += 6000;   // past the five-second host list
            const r = await t.call('POST', '/api/v1/sessions', { ...as, body: { kind: 'browser', machine: SOLO } });
            assert.equal(r.status, 201, r.text);
            await sessions.tick();
            assert.equal((await read(r.json.id)).state, 'placing');
            state.browser.push(own(SECOND, 'DESK  pc'));
            state.browser = state.browser.map((h) => (h.machine_id === SOLO ? { ...h, free: 2 } : h));
            const before = leases.length;
            await later();
            const s = await read(r.json.id);
            assert.deepEqual([s.state, s.end.reason], ['ended', 'unplaceable']);
            assert.match(s.end.detail, /Two of your machines are named "Desk PC"\. Rename one in OpenVibe\.Link/);
            assert.equal(leases.length, before, 'no desk was leased');
        });
    } finally { await t.close(); }
})().then(done).catch((e) => { console.error(e); process.exit(1); });
