'use strict';
// A session that names a compute pool still keeps to the person's choice of machines: a community machine (someone
// else's computer, even sandboxed) only for a person who chose community machines (12-13, server/placement-choices.js).
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const COMM = ids.newId('device');
    const FP = ids.newId('device');
    const OWN = ids.newId('device');
    const bea = ids.newId('user');
    // Review 4f66e49f point 2: a host whose trust Bot never gives ('partner') or none at all is no machine placement may
    // choose; the pool's broker used to label it partner and lease a desk there.
    const ODD = ids.newId('device');
    const NONE = ids.newId('device');
    const cy = ids.newId('user');
    let beaOwnOnline = false;
    const leases = [];
    const desks = {
        enabled: true,
        async hosts(subject) {
            if (subject === cy) {
                return [{ machine_id: ODD, trust: 'partner', shared: true, online: true, free: 2, max_browser_desks: 2 },
                    { machine_id: NONE, shared: true, online: true, free: 2, max_browser_desks: 2 }];
            }
            if (subject === bea) {
                return [{ machine_id: FP, trust: 'first-party', shared: true, online: true, free: 2, max_browser_desks: 2 },
                    ...(beaOwnOnline ? [{ machine_id: OWN, trust: 'user-owned', shared: false, online: true, free: 1, max_browser_desks: 1, free_ram_mb: 8192 }] : [])];
            }
            return [{ machine_id: COMM, trust: 'community', shared: true, online: true, free: 2, max_browser_desks: 2 }];
        },
        async lease(machine, _subject, body) { leases.push({ machine, ...body }); return { machine_id: machine, ...body, shared: true }; },
        async get(machine, desk) { return leases.find((l) => l.machine === machine && l.desk === desk) || null; },
        async end() { return { ended: true }; },
        async act() { return null; },
    };
    const t = await boot({ appOpts: { desks }, env: {
        RUN_SESSION_ORIGINS_ENABLED: '1',
        RUN_COMPUTE_POOLS: JSON.stringify({ browser: { strategy: 'automatic', currency: 'USD' } }),
        RUN_COMPUTE_INVENTORY: JSON.stringify({
            [COMM]: { pool: 'browser', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' },
            [FP]: { pool: 'browser', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' },
            [ODD]: { pool: 'browser', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' },
            [NONE]: { pool: 'browser', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' },
        }),
    } });
    const { sessions } = t.app.locals;
    const ada = ids.newId('user');
    const as = { token: t.network.signUser({ subject: ada }) };
    const open = async () => {
        const r = await t.call('POST', '/api/v1/sessions?pool=browser', { ...as, body: { kind: 'browser' } });
        assert.equal(r.status, 201, r.text);
        return r.json.id;
    };
    const read = async (id) => (await t.call('GET', '/api/v1/sessions/' + id, as)).json;

    try {
        let first;
        await check('a pool session never lands on a community machine for a person who did not choose them', async () => {
            first = await open();
            await sessions.tick();
            assert.equal((await read(first)).state, 'placing');
            assert.deepEqual(leases, [], 'no desk was leased on the community machine');
        });

        await check('once the person chooses community machines, the same pool places there', async () => {
            assert.equal((await t.call('PUT', '/api/v1/me/placement', { ...as, body: { community: true } })).status, 200);
            t.clock.offset += 6000;
            await sessions.tick();
            const s = await read(first);
            assert.deepEqual([s.state, s.placement.machine], ['running', COMM]);
        });

        // A session with an origin list runs only on the person's own unshared desk, which can hold the list
        // (candidates(), #254); a pool session asked the broker about every host and could land on a shared one.
        const beas = { token: t.network.signUser({ subject: bea }) };
        let bounded;
        await check('a pool session with an origin list never lands on a shared desk that cannot hold the list', async () => {
            const r = await t.call('POST', '/api/v1/sessions?pool=browser', { ...beas, body: { kind: 'browser', origins: ['https://example.org'] } });
            assert.equal(r.status, 201, r.text);
            bounded = r.json.id;
            await sessions.tick();
            assert.equal((await t.call('GET', '/api/v1/sessions/' + bounded, beas)).json.state, 'placing');
            assert.equal(leases.filter((l) => l.session === bounded).length, 0, 'no desk was leased on the shared host');
        });

        await check('once the person\'s own machine is online, the pool places the bounded session there', async () => {
            beaOwnOnline = true;
            t.clock.offset += 6000;
            await sessions.tick();
            const s = (await t.call('GET', '/api/v1/sessions/' + bounded, beas)).json;
            assert.deepEqual([s.state, s.placement.machine], ['running', OWN]);
            assert.deepEqual(leases.find((l) => l.session === bounded).origins, ['https://example.org']);
        });

        await check('a pool session never lands on a host whose trust class Bot never gives, or none', async () => {
            const cys = { token: t.network.signUser({ subject: cy }) };
            assert.equal((await t.call('PUT', '/api/v1/me/placement', { ...cys, body: { community: true } })).status, 200);
            const r = await t.call('POST', '/api/v1/sessions?pool=browser', { ...cys, body: { kind: 'browser' } });
            assert.equal(r.status, 201, r.text);
            t.clock.offset += 6000;
            await sessions.tick();
            assert.equal((await t.call('GET', '/api/v1/sessions/' + r.json.id, cys)).json.state, 'placing');
            assert.deepEqual(leases.filter((l) => l.session === r.json.id), [], 'no desk was leased on a host of unknown trust');
        });
    } finally { await t.close(); }
})().then(done).catch((e) => { console.error(e); process.exit(1); });
