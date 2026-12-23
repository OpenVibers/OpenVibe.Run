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
    const people = new Map();   // subject → (kind) → hosts, for a check that needs its own machines
    const desks = {
        enabled: true,
        async hosts(subject, kind = 'browser') { return people.has(subject) ? people.get(subject)(kind) : (state[kind] || []).map((h) => ({ ...h })); },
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

        const person = () => { const subject = ids.newId('user'); return { subject, as: { token: t.network.signUser({ subject }) } }; };
        const start = (who, body) => t.call('POST', '/api/v1/sessions', { ...who.as, body });

        await check('names that look the same are the same name: Unicode spellings, full-width letters and marks that draw nothing', async () => {
            const bo = person();
            const C = ids.newId('device'), D = ids.newId('device'), E = ids.newId('device'), F = ids.newId('device');
            const G = ids.newId('device'), H = ids.newId('device'), I = ids.newId('device'), J = ids.newId('device');
            const mine = [own(C, 'Caf\u00e9 desk'), own(D, 'Cafe\u0301 desk'), own(E, 'Studio'), own(F, 'Studio\u200B'),
                own(G, '\uFF27\uFF41\uFF52\uFF41\uFF47\uFF45'), own(H, 'garage'), own(I, '\u200B'), own(J, '\u200B')];
            people.set(bo.subject, (kind) => (kind === 'browser' ? mine.map((h) => ({ ...h })) : []));
            const before = leases.length;
            for (const machine of [C, D, E, F, G, H]) {
                const r = await start(bo, { kind: 'browser', machine });
                assert.equal(r.status, 409, `${machine}: ${r.text}`);
                assert.equal(r.json.code, 'run.session.machine_ambiguous');
                assert.doesNotMatch(r.json.detail, /\u200B/, 'the message carries no invisible mark');
            }
            const blank = await start(bo, { kind: 'browser', machine: I });
            assert.equal(blank.status, 201, 'a name of only invisible marks is no name: the machine is asked by its id ' + blank.text);
            assert.equal(leases.length, before, 'nothing was leased for the refused ones');
        });

        await check('a blank that takes room is a space, as on Computer\'s card: never nothing, never a letter', async () => {
            // OpenVibe.Computer#294 reads the braille blank and the Hangul fillers as a space: "Laptop\u2800" is shown as
            // "Laptop", "Lap\uFFA0top" as "Lap top". The same pairs are one name here, and a filler never joins two words.
            const twins = [['Laptop', 'Laptop\u2800'], ['Lap top', 'Lap\uFFA0top'], ['Lap top', 'Lap\u3164top'], ['Lap top', 'Lap\u1160top']];
            for (const [a, b] of twins) {
                const fo = person();   // one person a pair: Run keeps a person's host list for five seconds
                const M = ids.newId('device'), N = ids.newId('device');
                people.set(fo.subject, (kind) => (kind === 'browser' ? [own(M, a), own(N, b)] : []));
                for (const machine of [M, N]) {
                    const r = await start(fo, { kind: 'browser', machine });
                    assert.equal(r.status, 409, `${JSON.stringify([a, b])}: ${r.text}`);
                    assert.equal(r.json.code, 'run.session.machine_ambiguous');
                    assert.doesNotMatch(r.json.detail, /[\u115F\u1160\u2800\u3164\uFFA0]/, 'the message shows the blank as a space');
                }
            }
            const apart = person();
            const K = ids.newId('device'), L = ids.newId('device');
            people.set(apart.subject, (kind) => (kind === 'browser' ? [own(K, 'Laptop'), own(L, 'Lap\uFFA0top')] : []));
            const r = await start(apart, { kind: 'browser', machine: K });
            assert.equal(r.status, 201, '"Laptop" and "Lap top" read differently: not a shared name ' + r.text);
            const blank = person();
            const O = ids.newId('device'), P = ids.newId('device');
            people.set(blank.subject, (kind) => (kind === 'browser' ? [own(O, '\u2800'), own(P, '\u3164')] : []));
            assert.equal((await start(blank, { kind: 'browser', machine: O })).status, 201, 'a name of only blanks is no name');
        });

        await check('a twin that lends only the other kind of desk still makes the name shared', async () => {
            const X = ids.newId('device'), Y = ids.newId('device');
            const both = (free) => ({ ...own(X, 'Workstation'), free, kinds: ['browser', 'desktop'] });
            const cy = person();
            people.set(cy.subject, (kind) => (kind === 'desktop' ? [both(2)] : [both(2), own(Y, 'workstation')]));
            const r = await start(cy, { kind: 'desktop', machine: X });
            assert.equal(r.status, 409, r.text);
            assert.equal(r.json.code, 'run.session.machine_ambiguous');
            const back = await start(cy, { kind: 'browser', machine: Y });
            assert.equal(back.status, 409, 'and the other way round ' + back.text);

            const dee = person();
            let lists = { desktop: [both(0)], browser: [both(0)] };
            people.set(dee.subject, (kind) => lists[kind].map((h) => ({ ...h })));
            const w = await start(dee, { kind: 'desktop', machine: X });
            assert.equal(w.status, 201, w.text);
            await sessions.tick();
            assert.equal((await t.call('GET', '/api/v1/sessions/' + w.json.id, dee.as)).json.state, 'placing');
            lists = { desktop: [both(2)], browser: [both(2), own(Y, 'WORKSTATION')] };
            const before = leases.length;
            await later();
            const s = (await t.call('GET', '/api/v1/sessions/' + w.json.id, dee.as)).json;
            assert.deepEqual([s.state, s.end.reason], ['ended', 'unplaceable']);
            assert.match(s.end.detail, /Two of your machines are named "Workstation"/);
            assert.equal(leases.length, before, 'no desk was leased');
        });

        await check('a slow Bot does not hold the request; placement still checks before any lease', async () => {
            t.config.sessions.machineCheckMs = 50;
            const P = ids.newId('device'), Q = ids.newId('device');
            const eve = person();
            let open;
            const gate = new Promise((resolve) => { open = resolve; });
            people.set(eve.subject, (kind) => gate.then(() => (kind === 'browser' ? [own(P, 'Kitchen'), own(Q, 'kitchen')] : [])));
            let guard;
            const held = new Promise((_, reject) => { guard = setTimeout(() => reject(new Error('POST /sessions waited on a slow Bot')), 5000); });
            try {
                const r = await Promise.race([start(eve, { kind: 'browser', machine: P }), held]);
                assert.equal(r.status, 201, r.text);
                const before = leases.length;
                open();
                t.clock.offset += 6000;
                await sessions.tick();
                const s = (await t.call('GET', '/api/v1/sessions/' + r.json.id, eve.as)).json;
                assert.deepEqual([s.state, s.end && s.end.reason], ['ended', 'unplaceable']);
                assert.equal(leases.length, before, 'no desk was leased');
            } finally { clearTimeout(guard); open(); }
        });
    } finally { await t.close(); }
})().then(done).catch((e) => { console.error(e); process.exit(1); });
