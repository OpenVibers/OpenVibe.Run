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
const { DeskError, createDeskClient } = require('../server/sessions/desks');
const { createDesktopBilling } = require('../server/sessions/billing');

const ADA = ids.newId('user');
const BO = ids.newId('user');
const ADA_DESKTOPS_ON = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
const ADA_DESKTOPS_OFF = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2B';
const OFFICIAL = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C';
const COMMUNITY = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2D';
const BARE = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2E';      // first-party but not sandboxed: never used for anyone
const OFFLINE = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2F';
const BO_PC = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2G';     // Bo's own, not lent to anyone
const CY = ids.newId('user');
const CY_BOX = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2H';    // Cy's, lending both kinds, named "Cy box"
const CY_TWIN = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2J';   // Cy's, browser desks only, named "cy  BOX": the same name
const NEWCOMER = ids.newId('user');                  // no machine, never priced at Billing before
const DOT = ids.newId('user');                       // no machine; priced before (a start, a quote kept here), then erased at Billing
const EVE = ids.newId('user');                       // no machine; locked at 4¢ at Billing by another service, never here
const ZED = ids.newId('user');                       // no machine; locked at 0 at Billing: a start of theirs is free
const HOUR = '100000000';                            // 10¢ an hour, in nano-USD
const FROZEN = 'Paying at OpenVibe is paused just now, so it holds nothing: a desktop on its machines that costs you anything waits until it resumes, and one that is free to you still starts. Your own machines still work.';

/** Bot's GET /desk-hosts as Bot builds it: own machines only for their owner; a kind only where it is lent. */
function fakeDesks() {
    const calls = [];
    const machines = [
        { owner: ADA, entry: { machine_id: ADA_DESKTOPS_ON, trust: 'user-owned', shared: false, online: true, free: 1, kinds: ['browser', 'desktop'], name: 'Ada laptop' } },
        { owner: ADA, entry: { machine_id: ADA_DESKTOPS_OFF, trust: 'user-owned', shared: false, online: true, free: 2, kinds: ['browser'], name: 'Ada tower' } },
        { owner: BO, entry: { machine_id: BO_PC, trust: 'user-owned', shared: false, online: true, free: 2, kinds: ['browser', 'desktop'], name: 'Bo secret box' } },
        { owner: CY, entry: { machine_id: CY_BOX, trust: 'user-owned', shared: false, online: true, free: 1, kinds: ['browser', 'desktop'], name: 'Cy box' } },
        { owner: CY, entry: { machine_id: CY_TWIN, trust: 'user-owned', shared: false, online: true, free: 1, kinds: ['browser'], name: 'cy  BOX' } },
        { entry: { machine_id: OFFICIAL, trust: 'first-party', shared: true, online: true, free: 3, kinds: ['browser', 'desktop'], limits: { owner: BO } } },
        { entry: { machine_id: COMMUNITY, trust: 'community', shared: true, online: true, free: 0, kinds: ['browser', 'desktop'], limits: null } },
        { entry: { machine_id: BARE, trust: 'first-party', shared: false, online: true, free: 4, kinds: ['browser', 'desktop'] } },
        { entry: { machine_id: OFFLINE, trust: 'first-party', shared: true, online: false, free: 0, kinds: ['browser', 'desktop'] } },
    ];
    const state = { failing: null };   // a kind whose list Bot does not give (as desks.js throws when Bot does not answer)
    return {
        enabled: true, note: 'a fake Bot', calls, state,
        async hosts(subject, kind = 'browser') {
            calls.push(['hosts', subject, kind]);
            if (state.failing === kind) throw new DeskError(503, 'run.session.bot_unavailable', 'Bot did not answer (a test)', { retryable: true });
            return machines.filter((m) => (!m.owner || m.owner === subject) && m.entry.kinds.includes(kind)).map((m) => ({ ...m.entry }));
        },
        async lease() { calls.push(['lease']); throw new Error('a read never leases'); },
        async get() { return null; },
        async act() { throw new Error('no'); },
        async end() { return null; },
        status: () => ({ enabled: true }),
    };
}

/**
 * OpenVibe.Billing as it answers (server/api/internal.js, server/api/v1.js, server/app.js, server/ops/price-book.js):
 * a person's price (/internal/credits/prices/<usr_…>) stores their price-lock day the first time it is read
 * (forSubject → lockOf) and is served while frozen; a hold is refused while frozen (notFrozen, 503 billing.frozen);
 * the public price book (/api/v1/prices) and /api/health (`frozen`) write nothing. `down`: Billing does not answer.
 */
function fakeBilling() {
    const calls = [];
    const locks = new Set();
    const locked = new Map();   // subject → the price on their lock day, when lower than today's
    const state = { down: false, frozen: false, health: null, hour: HOUR };
    const today = () => [{ item: 'computer.hour', kind: 'unit_price_nano', unit: 'hour', value: state.hour, effective_from: '2026-12-01T00:00:00.000Z', note: '' }];
    const server = http.createServer((req, res) => {
        calls.push([req.method, req.url]);
        const send = (status, doc) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(doc)); };
        if (state.down) return send(503, { code: 'billing.unavailable' });
        if (req.method === 'GET' && req.url === '/api/health') return send(200, state.health || { ok: true, service: 'billing', frozen: state.frozen });
        if (req.method === 'GET' && req.url === '/api/v1/prices') return send(200, { rule: 'the lower one', current: today(), history: { 'computer.hour': today() }, promotions: [] });
        const m = /^\/internal\/credits\/prices\/(usr_[0-9A-Za-z]+)$/.exec(req.url);
        if (req.method === 'GET' && m) {
            locks.add(m[1]);
            const mine = (p) => (locked.has(m[1]) && BigInt(locked.get(m[1])) < BigInt(p.value) ? { ...p, value: locked.get(m[1]), today: p.value, locked: true } : { ...p, today: p.value, locked: false });
            return send(200, { subject: m[1], locked_at: '2026-12-28T00:00:00.000Z', prices: today().map(mine), membership: null });
        }
        if (req.method === 'POST' && req.url === '/internal/credits/holds' && state.frozen) return send(503, { code: 'billing.frozen' });
        send(404, { code: 'not_found' });
    });
    return { calls, locks, locked, state, server };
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
        assert.deepStrictEqual(own, [{ name: 'Ada laptop', class: 'own', machine: ADA_DESKTOPS_ON, free: true, hour_nano: '0', exact: true, price: 'free' }]);
        assert.ok(!r.text.includes(ADA_DESKTOPS_OFF) && !r.text.includes('Ada tower'), 'desktops switched off: not a desktop host');
        const browsers = await read(t, 'browser', as(t, ADA));
        assert.deepStrictEqual(browsers.json.hosts.filter((h) => h.class === 'own').map((h) => h.machine).sort(), [ADA_DESKTOPS_ON, ADA_DESKTOPS_OFF].sort(), 'both lend it browser desks');
    });

    await check('an official host is listed with the most an hour costs (today\'s price book), in approved_hour_nano units and in words', async () => {
        billing.calls.length = 0;
        const r = await read(t, 'desktop', as(t, ADA));
        const official = r.json.hosts.filter((h) => h.class === 'official');
        assert.deepStrictEqual(official, [{ name: 'OpenVibe machine', class: 'official', free: true, hour_nano: HOUR, exact: false, price: 'up to $0.10 an hour' }], 'one: the unsandboxed and the offline ones a start would never use are left out; Ada was never priced, so today\'s price is the most hers can be (not exact)');
        assert.deepStrictEqual(r.json.payments, { open: true, detail: null });
        assert.deepStrictEqual(r.json.kind, 'desktop');
        assert.deepStrictEqual(billing.calls.map((c) => c.join(' ')).sort(), ['GET /api/health', 'GET /api/v1/prices'], 'the public price book and the freeze, nothing else: no person\'s price, no quote, no hold');
        const browser = await read(t, 'browser', as(t, ADA));
        assert.deepStrictEqual(browser.json.hosts.filter((h) => h.class === 'official').map((h) => h.price), ['free'], 'a browser desk is not charged by the desktop billing');
        assert.strictEqual(await t.db.value('SELECT count(*)::int FROM run_sessions'), 0, 'reading writes no session');
        assert.ok(!desks.calls.some((c) => c[0] === 'lease'), 'reading leases no desk');
    });

    await check('another person\'s private machine is never listed, and nothing names whose a lent machine is', async () => {
        const r = await read(t, 'desktop', as(t, ADA));
        for (const secret of [BO_PC, 'Bo secret box', BO, OFFICIAL, COMMUNITY, BARE, OFFLINE]) assert.ok(!r.text.includes(secret), `${secret} stays out of Ada's answer`);
        for (const h of r.json.hosts) assert.deepStrictEqual(Object.keys(h).sort(), (h.class === 'own' ? ['class', 'exact', 'free', 'hour_nano', 'machine', 'name', 'price'] : ['class', 'exact', 'free', 'hour_nano', 'name', 'price']));
        const bo = await read(t, 'desktop', as(t, BO));
        assert.deepStrictEqual(bo.json.hosts.filter((h) => h.class === 'own').map((h) => h.machine), [BO_PC], 'Bo sees his own');
        assert.ok(!bo.text.includes(ADA_DESKTOPS_ON) && !bo.text.includes('Ada laptop'));
    });

    await check('a community machine is listed only for a person who chose community machines, and without its id', async () => {
        assert.ok(!names(await read(t, 'desktop', as(t, ADA))).includes('Community computer'));
        assert.strictEqual((await t.call('PUT', '/api/v1/me/placement', { ...as(t, ADA), body: { community: true } })).status, 200);
        const r = await read(t, 'desktop', as(t, ADA));
        assert.deepStrictEqual(r.json.hosts.map((h) => [h.class, h.free]), [['own', true], ['official', true], ['shared', false]]);
        assert.deepStrictEqual(r.json.hosts[2], { name: 'Community computer', class: 'shared', free: false, hour_nano: '0', exact: true, price: 'free' });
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

    await check('a look never touches the person\'s billing record: no price-lock day is stored, with machines or none, read twice at once', async () => {
        billing.calls.length = 0;
        const [a, b, c] = await Promise.all([read(t, 'desktop', as(t, NEWCOMER)), read(t, 'desktop', as(t, NEWCOMER)), read(t, 'desktop', as(t, ADA))]);
        for (const r of [a, b, c]) assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual([...billing.locks], [], 'Billing stored no price lock for anyone');
        assert.ok(!billing.calls.some((x) => x[1].startsWith('/internal/')), 'no internal Billing route at all');
        assert.deepStrictEqual(a.json.hosts.map((h) => h.class), ['official'], 'no machine of their own: the official one');
    });

    await check('Billing frozen: it still serves prices but refuses holds, so the priced host stays listed at the public ceiling, not open, and payments say holds are paused', async () => {
        billing.state.frozen = true;
        try {
            const r = await read(t, 'desktop', as(t, ADA));
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.hosts.map((h) => h.class), ['own', 'official'], 'a start whose own price is 0 still goes ahead while frozen, so the machine is not hidden');
            assert.deepStrictEqual(r.json.hosts[1], { name: 'OpenVibe machine', class: 'official', free: true, hour_nano: HOUR, exact: false, price: 'up to $0.10 an hour' });
            assert.deepStrictEqual(r.json.payments, { open: false, detail: FROZEN });
            assert.strictEqual(r.json.hosts[0].price, 'free');
        } finally { billing.state.frozen = false; }
    });

    await check('a Billing health that does not say whether it is frozen is no answer: the priced host stays listed, never "open"', async () => {
        billing.state.health = { ok: true, service: 'billing' };
        try {
            const r = await read(t, 'desktop', as(t, ADA));
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.hosts.filter((h) => h.class === 'official'), [{ name: 'OpenVibe machine', class: 'official', free: true, hour_nano: HOUR, exact: false, price: 'up to $0.10 an hour' }],
                'a freeze not read is not a freeze known: the machine is not hidden as if it were');
            assert.strictEqual(r.json.payments.open, false);
            assert.match(r.json.payments.detail, /could not read the price/);
        } finally { billing.state.health = null; }
    });

    await check('Bot not giving the other kind\'s list: 503 to try again, never an own machine whose twin name it could not check', async () => {
        desks.state.failing = 'browser';
        try {
            const r = await read(t, 'desktop', as(t, CY));
            assert.deepStrictEqual([r.status, r.json && r.json.code], [503, 'run.session.bot_unavailable'], r.text);
            assert.ok(!r.text.includes(CY_BOX) && !r.text.includes('Cy box'));
        } finally { desks.state.failing = null; }
        const ok = await read(t, 'desktop', as(t, CY));
        assert.strictEqual(ok.status, 200, ok.text);
        assert.deepStrictEqual(ok.json.hosts.filter((h) => h.class === 'own'), [], 'both lists read: "Cy box" shares its name with a browser-only machine, so it is not offered');
    });

    await check('Billing not answering: the priced host stays listed without a price, never "open", and payments say why', async () => {
        billing.state.down = true;
        try {
            const r = await read(t, 'desktop', as(t, ADA));
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.hosts.map((h) => h.class), ['own', 'official'], 'a price not read does not make the machine vanish');
            assert.deepStrictEqual(r.json.hosts[1], { name: 'OpenVibe machine', class: 'official', free: true, hour_nano: null, exact: false, price: 'price not known just now' });
            assert.strictEqual(r.json.payments.open, false);
            assert.match(r.json.payments.detail, /could not read the price/);
        } finally { billing.state.down = false; }
    });
    await check('a quote Run kept is no proof Billing keeps the lock: after an erasure at Billing a look recreates nothing and asks no person\'s price', async () => {
        // DOT started a priced desktop before, so Run kept its quote (billing_hour_nano); then DOT's account data was
        // erased at Billing, which deletes price_locks (OpenVibe.Billing server/account-data.js), and not Run's row.
        await t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, billing_state, billing_hour_nano, billing_hold_nano)
            VALUES ($1, $2, 'desktop', 'ended', 1280, 800, 3600, 900, 'before', $3, $3, 'released', 40000000, 40000000)`, [`ses_${ids.newId('user').slice(4)}`, `user:${DOT}`, Date.now() - 86_400_000]);
        billing.locks.delete(DOT);
        billing.calls.length = 0;
        const [dot, svc] = await Promise.all([read(t, 'desktop', as(t, DOT)), read(t, 'desktop', { cap: ['run.session.create'], sub: 'svc:computer', headers: { 'X-OV-Subject': DOT } })]);
        assert.strictEqual(dot.status, 200, dot.text);
        assert.deepStrictEqual(billing.calls.filter((c) => c[1].startsWith('/internal/')), [], 'Billing\'s personal price reader (which stores a lock) is never called by a look');
        assert.deepStrictEqual([...billing.locks], [], 'no erased price-lock day is recreated');
        assert.deepStrictEqual(dot.json.hosts, [{ name: 'OpenVibe machine', class: 'official', free: true, hour_nano: HOUR, exact: false, price: 'up to $0.10 an hour' }], 'today\'s price, the most DOT can pay');
        assert.deepStrictEqual(svc.json, dot.json, 'the same for a service acting for them');
    });

    await check('a price above 0 is never called exact: a lock taken outside Run, or paying not open to the person, can only make it less', async () => {
        // EVE's lock (4¢) was set by another service; Billing does not say to a reader who is outside its rollout (only
        // a hold answers billing.not_enabled, and that start is free). Either way 10¢ is the most, not what they pay.
        billing.locks.add(EVE);
        billing.locked.set(EVE, '40000000');
        billing.calls.length = 0;
        for (const who of [EVE, DOT, ADA]) {
            const r = await read(t, 'desktop', as(t, who));
            assert.deepStrictEqual(r.json.hosts.filter((h) => h.class === 'official').map((h) => [h.hour_nano, h.exact, h.price]), [[HOUR, false, 'up to $0.10 an hour']], who);
        }
        assert.deepStrictEqual(billing.calls.filter((c) => c[1].startsWith('/internal/')), [], 'no person\'s own price read');
        assert.deepStrictEqual([...billing.locks], [EVE], 'EVE\'s lock is left as it was');
    });

    await check('a desktop that costs nothing today still starts while Billing is frozen (no hold), so it is listed free', async () => {
        billing.state.hour = '0';
        billing.state.frozen = true;
        try {
            const r = await read(t, 'desktop', as(t, ADA));
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.hosts.filter((h) => h.class === 'official'), [{ name: 'OpenVibe machine', class: 'official', free: true, hour_nano: '0', exact: true, price: 'free' }]);
            assert.deepStrictEqual(r.json.payments, { open: true, detail: null }, 'nothing to hold: the freeze does not stop it');
            billing.state.hour = HOUR;
            const priced = await read(t, 'desktop', as(t, ADA));
            assert.deepStrictEqual(priced.json.hosts.map((h) => [h.class, h.price]), [['own', 'free'], ['official', 'up to $0.10 an hour']], 'priced again: listed at the ceiling while frozen');
            assert.deepStrictEqual(priced.json.payments, { open: false, detail: FROZEN });
        } finally { billing.state.hour = HOUR; billing.state.frozen = false; }
    });

    await check('frozen, with a public 10¢: the real start path runs a person locked at 0 free with no hold, and that person\'s look lists the host it lands on', async () => {
        // The start's own money step (server/sessions/billing.js hold()) on rows a start writes: ZED approved 10¢ and
        // is locked at 0 at Billing; ADA approved 10¢ and has no lock. Billing is frozen: it serves prices, refuses holds.
        billing.locked.set(ZED, '0');
        billing.state.frozen = true;
        const money = createDesktopBilling({ config: t.config, db: t.db, log: { warn() {} } });
        const row = async (who) => {
            const id = `ses_${ids.newId('user').slice(4)}`;
            await t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, billing_max_hour_nano)
                VALUES ($1, $2, 'desktop', 'placing', 1280, 800, 3600, 900, 'frozen', $3, $3, $4)`, [id, `user:${who}`, Date.now(), HOUR]);
            return { id };
        };
        try {
            const look = await read(t, 'desktop', as(t, ZED));
            assert.strictEqual(look.status, 200, look.text);
            assert.deepStrictEqual(look.json.hosts, [{ name: 'OpenVibe machine', class: 'official', free: true, hour_nano: HOUR, exact: false, price: 'up to $0.10 an hour' }], 'the look cannot read ZED\'s own price, so it shows the ceiling, and does not hide the host ZED starts on');
            assert.deepStrictEqual(look.json.payments, { open: false, detail: FROZEN });
            billing.calls.length = 0;
            assert.deepStrictEqual(await money.hold(await row(ZED)), { ok: true }, 'locked at 0: the start goes ahead');
            assert.ok(!billing.calls.some((c) => c[0] === 'POST'), 'and takes no hold');
            assert.deepStrictEqual(await money.hold(await row(ADA)), { wait: true }, 'a start that costs something waits while holds are paused');
            assert.deepStrictEqual(billing.calls.filter((c) => c[0] === 'POST').map((c) => c[1]), ['/internal/credits/holds'], 'Billing refused the hold it was asked for');
        } finally { billing.state.frozen = false; billing.locked.delete(ZED); }
    });

    await check('one person reading again and again, or many times at once, costs Bot each list once per few seconds: every desk call of Run shares one limit at Bot', async () => {
        // Bot counts all of Run's desk calls (lists, leases, lease checks) against svc:run (bot.desk_session, 600 a
        // minute, 6000 an hour). Uncached, 240 looks a minute from one address were 480 of them, and every other
        // person's placement and lease checks were refused once the hour's 6000 were gone.
        t.clock.offset += 10_000;
        const bo = () => desks.calls.filter((c) => c[0] === 'hosts' && c[1] === BO).length;
        const before = bo();
        const burst = await Promise.all(Array.from({ length: 20 }, () => read(t, 'desktop', as(t, BO))));
        for (const r of burst) assert.strictEqual(r.status, 200, r.text);
        for (let i = 0; i < 20; i++) assert.strictEqual((await read(t, 'desktop', as(t, BO))).status, 200);
        assert.strictEqual(bo() - before, 2, 'this kind\'s list and the other kind\'s, once each for 40 looks');
        assert.deepStrictEqual(burst[19].json, burst[0].json);
        const ada = await read(t, 'desktop', as(t, ADA));
        assert.ok(!ada.text.includes(BO_PC) && ada.json.hosts.some((h) => h.machine === ADA_DESKTOPS_ON), 'one person\'s lists never answer another\'s look');
        t.clock.offset += 5_000;
        await read(t, 'desktop', as(t, BO));
        assert.strictEqual(bo() - before, 4, 'read again once the few seconds are over');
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
    // The real desk client (server/sessions/desks.js) on a fake Bot: a 404 or a reply without `hosts` is no list.
    const bot = { replies: {} };   // `${subject}:${kind}` → a reply: an object (sent as 200), 'missing' (404), 'nolist' ({ ok })
    const entry = (id, name) => ({ machine_id: id, trust: 'user-owned', shared: false, online: true, free: 1, name });
    const realDesks = createDeskClient({ config: { oauth: { clientId: 'run', clientSecret: 'test-only' }, network: { internalUrl: 'https://network.test' },
        dispatch: { botUrl: 'https://bot.test', botAudience: 'openvibe.bot', timeoutMs: 1000 } }, fetchImpl: async (url, options) => {
        if (url.endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 'test-only', token_type: 'Bearer', expires_in: 3600 }), { status: 200 });
        const kind = url.endsWith('?kind=desktop') ? 'desktop' : 'browser';
        const mode = bot.replies[`${options.headers['X-OV-Subject']}:${kind}`] ?? { hosts: [] };
        return mode === 'missing' ? new Response(JSON.stringify({ code: 'not_found' }), { status: 404 })
            : mode === 'nolist' ? new Response(JSON.stringify({ ok: true }), { status: 200 })
                : new Response(JSON.stringify(mode), { status: 200 });
    } });
    const real = await boot({ appOpts: { desks: realDesks } });
    await check('Bot answering a list with a 404 or without hosts: 502 to try again, never an unchecked own machine nor "none"', async () => {
        bot.replies[`${CY}:desktop`] = { hosts: [entry(CY_BOX, 'Cy box')] };
        for (const mode of ['missing', 'nolist']) {
            bot.replies[`${CY}:browser`] = mode;
            const r = await read(real, 'desktop', as(real, CY));
            assert.deepStrictEqual([r.status, r.json && r.json.code], [502, 'run.session.bad_hosts_reply'], `${mode}: ${r.text}`);
            assert.ok(!r.text.includes(CY_BOX) && !r.text.includes('Cy box'), `${mode}: the twin was never checked`);
        }
        bot.replies[`${CY}:browser`] = { hosts: [entry(CY_TWIN, 'cy  BOX')] };
        const twin = await read(real, 'desktop', as(real, CY));
        assert.deepStrictEqual([twin.status, twin.json.hosts], [200, []], 'both lists read: the twin name is caught, as a start would');
        bot.replies[`${CY}:browser`] = { hosts: [] };
        real.clock.offset += 5_000;   // a list read in full is used again for a few seconds, as placement's is
        const alone = await read(real, 'desktop', as(real, CY));
        assert.deepStrictEqual(alone.json.hosts.map((h) => h.machine), [CY_BOX], 'no twin: offered');
        real.clock.offset += 5_000;
        for (const mode of ['missing', 'nolist']) {
            bot.replies[`${CY}:desktop`] = mode;
            const r = await read(real, 'desktop', as(real, CY));
            assert.deepStrictEqual([r.status, r.json && r.json.code], [502, 'run.session.bad_hosts_reply'], `the kind's own list, ${mode}: no answer, not "no machines"`);
        }
    });
    await real.close();
    billing.server.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
