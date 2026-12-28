'use strict';
/**
 * GET /api/v1/me/desk-hosts?kind=browser|desktop (server/api/sessions.js, sessions.deskHosts, billing quote): the
 * machines that would take a new session of that kind from this person now, each with the hour price the billing
 * module would ask, and whether a priced start can be paid. A fake Bot answers per person and kind as Bot's
 * GET /desk-hosts does (an own machine only for its owner, a desktop list only of machines lending desktops); a fake
 * Billing answers its price book.
 *
 *   node test/me-desk-hosts.test.js
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const ADA = ids.newId('user');
const BO = ids.newId('user');
const ADA_DESKTOPS_ON = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
const ADA_DESKTOPS_OFF = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2B';
const OFFICIAL = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C';
const COMMUNITY = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2D';
const BARE = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2E';      // first-party but not sandboxed: never used for anyone
const OFFLINE = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2F';
const BO_PC = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2G';     // Bo's own, not lent to anyone
const HOUR = '100000000';                            // 10¢ an hour, in nano-USD

/** Bot's GET /desk-hosts as Bot builds it: own machines only for their owner; a kind only where it is lent. */
function fakeDesks() {
    const calls = [];
    const machines = [
        { owner: ADA, entry: { machine_id: ADA_DESKTOPS_ON, trust: 'user-owned', shared: false, online: true, free: 1, kinds: ['browser', 'desktop'], name: 'Ada laptop' } },
        { owner: ADA, entry: { machine_id: ADA_DESKTOPS_OFF, trust: 'user-owned', shared: false, online: true, free: 2, kinds: ['browser'], name: 'Ada tower' } },
        { owner: BO, entry: { machine_id: BO_PC, trust: 'user-owned', shared: false, online: true, free: 2, kinds: ['browser', 'desktop'], name: 'Bo secret box' } },
        { entry: { machine_id: OFFICIAL, trust: 'first-party', shared: true, online: true, free: 3, kinds: ['browser', 'desktop'], limits: { owner: BO } } },
        { entry: { machine_id: COMMUNITY, trust: 'community', shared: true, online: true, free: 0, kinds: ['browser', 'desktop'], limits: null } },
        { entry: { machine_id: BARE, trust: 'first-party', shared: false, online: true, free: 4, kinds: ['browser', 'desktop'] } },
        { entry: { machine_id: OFFLINE, trust: 'first-party', shared: true, online: false, free: 0, kinds: ['browser', 'desktop'] } },
    ];
    return {
        enabled: true, note: 'a fake Bot', calls,
        async hosts(subject, kind = 'browser') {
            calls.push(['hosts', subject, kind]);
            return machines.filter((m) => (!m.owner || m.owner === subject) && m.entry.kinds.includes(kind)).map((m) => ({ ...m.entry }));
        },
        async lease() { calls.push(['lease']); throw new Error('a read never leases'); },
        async get() { return null; },
        async act() { throw new Error('no'); },
        async end() { return null; },
        status: () => ({ enabled: true }),
    };
}

function fakeBilling() {
    const calls = [];
    const state = { down: false };
    const server = http.createServer((req, res) => {
        calls.push([req.method, req.url]);
        const send = (status, doc) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(doc)); };
        if (state.down) return send(503, { code: 'billing.frozen' });
        const m = /^\/internal\/credits\/prices\/(usr_[0-9A-Z]+)$/.exec(req.url);
        if (req.method === 'GET' && m) return send(200, { subject: m[1], prices: [{ item: 'computer.hour', kind: 'unit_price_nano', unit: 'hour', value: HOUR }] });
        send(404, { code: 'not_found' });
    });
    return { calls, state, server };
}

const as = (t, subject) => ({ token: t.network.signUser({ subject }) });
const read = (t, kind, opts) => t.call('GET', `/api/v1/me/desk-hosts${kind ? `?kind=${kind}` : ''}`, opts);
const names = (r) => r.json.hosts.map((h) => h.name);

(async () => {
    const billing = fakeBilling();
    const billingUrl = await new Promise((r) => billing.server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${billing.server.address().port}`)));
    const desks = fakeDesks();
    const t = await boot({ appOpts: { desks }, env: { RUN_DESKTOP_BILLING: '1', RUN_BILLING_URL: billingUrl, OV_OAUTH_CLIENT_SECRET: 'run-test-secret', RUN_BILLING_TIMEOUT_MS: '2000' } });

    await check('desktops: the own machine with desktops on is listed free, the one with desktops off is not', async () => {
        const r = await read(t, 'desktop', as(t, ADA));
        assert.strictEqual(r.status, 200, r.text);
        const own = r.json.hosts.filter((h) => h.class === 'own');
        assert.deepStrictEqual(own, [{ name: 'Ada laptop', class: 'own', machine: ADA_DESKTOPS_ON, free: true, hour_nano: '0', price: 'free' }]);
        assert.ok(!r.text.includes(ADA_DESKTOPS_OFF) && !r.text.includes('Ada tower'), 'desktops switched off: not a desktop host');
        const browsers = await read(t, 'browser', as(t, ADA));
        assert.deepStrictEqual(browsers.json.hosts.filter((h) => h.class === 'own').map((h) => h.machine).sort(), [ADA_DESKTOPS_ON, ADA_DESKTOPS_OFF].sort(), 'both lend it browser desks');
    });

    await check('an official host is listed with the hour price Billing would ask this person, in approved_hour_nano units and in words', async () => {
        billing.calls.length = 0;
        const r = await read(t, 'desktop', as(t, ADA));
        const official = r.json.hosts.filter((h) => h.class === 'official');
        assert.deepStrictEqual(official, [{ name: 'OpenVibe machine', class: 'official', free: true, hour_nano: HOUR, price: '$0.10 an hour' }], 'one: the unsandboxed and the offline ones a start would never use are left out');
        assert.deepStrictEqual(r.json.payments, { open: true, detail: null });
        assert.deepStrictEqual(r.json.kind, 'desktop');
        assert.deepStrictEqual(billing.calls, [['GET', `/internal/credits/prices/${ADA}`]], 'a price read and nothing else: no quote, no hold');
        const browser = await read(t, 'browser', as(t, ADA));
        assert.deepStrictEqual(browser.json.hosts.filter((h) => h.class === 'official').map((h) => h.price), ['free'], 'a browser desk is not charged by the desktop billing');
        assert.strictEqual(await t.db.value('SELECT count(*)::int FROM run_sessions'), 0, 'reading writes no session');
        assert.ok(!desks.calls.some((c) => c[0] === 'lease'), 'reading leases no desk');
    });

    await check('another person\'s private machine is never listed, and nothing names whose a lent machine is', async () => {
        const r = await read(t, 'desktop', as(t, ADA));
        for (const secret of [BO_PC, 'Bo secret box', BO, OFFICIAL, COMMUNITY, BARE, OFFLINE]) assert.ok(!r.text.includes(secret), `${secret} stays out of Ada's answer`);
        for (const h of r.json.hosts) assert.deepStrictEqual(Object.keys(h).sort(), (h.class === 'own' ? ['class', 'free', 'hour_nano', 'machine', 'name', 'price'] : ['class', 'free', 'hour_nano', 'name', 'price']));
        const bo = await read(t, 'desktop', as(t, BO));
        assert.deepStrictEqual(bo.json.hosts.filter((h) => h.class === 'own').map((h) => h.machine), [BO_PC], 'Bo sees his own');
        assert.ok(!bo.text.includes(ADA_DESKTOPS_ON) && !bo.text.includes('Ada laptop'));
    });

    await check('a community machine is listed only for a person who chose community machines, and without its id', async () => {
        assert.ok(!names(await read(t, 'desktop', as(t, ADA))).includes('Community computer'));
        assert.strictEqual((await t.call('PUT', '/api/v1/me/placement', { ...as(t, ADA), body: { community: true } })).status, 200);
        const r = await read(t, 'desktop', as(t, ADA));
        assert.deepStrictEqual(r.json.hosts.map((h) => [h.class, h.free]), [['own', true], ['official', true], ['shared', false]]);
        assert.deepStrictEqual(r.json.hosts[2], { name: 'Community computer', class: 'shared', free: false, hour_nano: '0', price: 'free' });
        await t.call('PUT', '/api/v1/me/placement', { ...as(t, ADA), body: { community: false } });
    });

    await check('a service alone is 403; a service acting for the person with run.session.create reads theirs', async () => {
        const alone = await read(t, 'desktop', { cap: ['run.session.create'], sub: 'svc:computer' });
        assert.deepStrictEqual([alone.status, alone.json.code], [403, 'run.desk_hosts.person_only']);
        const noCap = await read(t, 'desktop', { cap: ['run.session.read'], sub: 'svc:computer', headers: { 'X-OV-Subject': ADA } });
        assert.strictEqual(noCap.status, 403, 'not the scope a start needs');
        const acting = await read(t, 'desktop', { cap: ['run.session.create'], sub: 'svc:computer', headers: { 'X-OV-Subject': ADA } });
        assert.strictEqual(acting.status, 200, acting.text);
        assert.deepStrictEqual(acting.json, (await read(t, 'desktop', as(t, ADA))).json);
        assert.strictEqual((await read(t, 'desktop', { token: null })).status, 401);
        assert.strictEqual((await read(t, 'gpu', as(t, ADA))).status, 422);
    });

    await check('the OpenAPI document carries the route (a local entry until openvibe-contracts has it)', async () => {
        const doc = (await t.call('GET', '/openapi.json', { token: null })).json;
        const op = doc.paths['/api/v1/me/desk-hosts'].get;
        assert.deepStrictEqual(op['x-openvibe-capabilities'], ['run.session.create']);
        assert.deepStrictEqual(op.parameters[0].schema.enum, ['browser', 'desktop']);
        assert.ok(doc.paths['/api/v1/sessions'], 'the contracts\' own paths are kept');
    });

    await check('Billing not answering: the priced host is left out and payments say why', async () => {
        billing.state.down = true;
        try {
            const r = await read(t, 'desktop', as(t, ADA));
            assert.deepStrictEqual(r.json.hosts.map((h) => h.class), ['own']);
            assert.strictEqual(r.json.payments.open, false);
            assert.match(r.json.payments.detail, /could not read the price/);
        } finally { billing.state.down = false; }
    });
    await t.close();

    // On, but without Billing's address: no desktop starts on OpenVibe's machines (server/sessions/billing.js).
    const closed = await boot({ appOpts: { desks: fakeDesks() }, env: { RUN_DESKTOP_BILLING: '1' } });
    await check('payments closed: no official desktop host is offered, the person\'s own still is, and the sentence says so', async () => {
        const r = await read(closed, 'desktop', as(closed, ADA));
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(r.json.hosts.map((h) => [h.class, h.price]), [['own', 'free']]);
        assert.deepStrictEqual(r.json.payments, { open: false, detail: 'Desktops on OpenVibe\'s machines cannot be paid for right now, so none starts there. Your own machines still work.' });
        const browser = await read(closed, 'browser', as(closed, ADA));
        assert.ok(browser.json.hosts.some((h) => h.class === 'official'), 'a browser desk does not wait on desktop payments');
        assert.strictEqual(browser.json.payments.open, true);
    });
    await closed.close();

    const off = await boot({ appOpts: { desks: fakeDesks() } });
    await check('desktop billing off (the default): an official desktop host costs nothing here', async () => {
        const r = await read(off, 'desktop', as(off, ADA));
        assert.deepStrictEqual(r.json.hosts.filter((h) => h.class === 'official').map((h) => [h.hour_nano, h.price]), [['0', 'free']]);
        assert.deepStrictEqual(r.json.payments, { open: true, detail: null });
    });
    await off.close();
    billing.server.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
