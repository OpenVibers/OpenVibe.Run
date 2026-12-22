'use strict';
/**
 * Desktops billed for the minutes they ran (plan 281, server/sessions/billing.js): a desktop on OpenVibe's machines is
 * held at Billing at the person's own price before its desk is leased, and settled for the metered desk time when it
 * ends. A fake Billing checks every request against the released contracts and charges the way Billing's settle does.
 *
 *   node test/sessions-desktop-billing.test.js
 */
const assert = require('assert');
const http = require('http');
const contracts = require('openvibe-contracts');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { loadConfig } = require('../server/config');
const { createDesktopBilling } = require('../server/sessions/billing');

const OWN = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
const OPENVIBE = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C';
const HOUR = 100_000_000n;   // 10¢ an hour, in nano-USD

function fakeBilling(clock) {
    const calls = [];
    const state = { broke: new Set(), closed: new Set(), down: false, leaseMs: 300_000 };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : null;
            calls.push({ method: req.method, path: req.url, body, auth: req.headers.authorization });
            const send = (status, doc) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(doc)); };
            if (state.down) return send(503, { code: 'billing.frozen' });
            const price = /^\/internal\/credits\/prices\/(usr_[0-9A-Z]+)$/.exec(req.url);
            if (req.method === 'GET' && price) return send(200, { subject: price[1], prices: [{ item: 'computer.hour', kind: 'unit_price_nano', unit: 'hour', value: String(HOUR) }, { item: 'ai.gpu', kind: 'margin_percent', unit: null, value: '5' }] });
            const lease = () => new Date(Date.now() + clock.offset + state.leaseMs).toISOString();
            if (req.method === 'POST' && req.url === '/internal/credits/holds') {
                const v = contracts.validate('billing.credit-hold-create-request@1', body);
                if (!v.valid) return send(400, { code: 'contract', errors: v.errors });
                if (state.broke.has(body.subject.id)) return send(402, { code: 'billing.insufficient_funds' });
                if (state.closed.has(body.subject.id)) return send(503, { code: 'billing.not_enabled' });
                return send(201, { hold_id: `hld_${body.idempotency_key.slice(-26)}`, held_nano_usd: body.max_nano_usd, lease_expires_at: lease(), status: 'active' });
            }
            const op = /^\/internal\/credits\/holds\/([^/]+)\/(extend|settle|release)$/.exec(req.url);
            if (req.method === 'POST' && op) {
                if (op[2] === 'extend') { assert.ok(contracts.validate('billing.credit-hold-extend-request@1', body).valid); return send(200, { hold_id: op[1], lease_expires_at: lease(), status: 'extended' }); }
                if (op[2] === 'release') return send(200, { hold_id: op[1], status: 'released' });
                const v = contracts.validate('billing.credit-hold-settle-request@1', body);
                if (!v.valid) return send(400, { code: 'contract', errors: v.errors });
                return send(200, { hold_id: op[1], charge_nano_usd: String(chargeOf(body)) });
            }
            send(404, { code: 'not_found' });
        });
    });
    return { calls, state, server };
}

/** What Billing's settleHold charges: ceil(tokens × rate / 1e6) per component, plus the per-request part. */
function chargeOf(body) {
    const units = BigInt(body.usage.input_tokens);
    const rate = BigInt(body.retail.nano_usd_per_m.input);
    return (units * rate + 999_999n) / 1_000_000n + BigInt(body.retail.per_request_nano_usd);
}

function fakeDesks(order) {
    const leases = new Map();
    return {
        enabled: true, note: 'a fake Bot', leases,
        async hosts(_subject, kind) { return kind === 'desktop' ? [{ machine_id: OPENVIBE, trust: 'first-party', shared: true, online: true, free: 4, kinds: ['desktop'] }] : []; },
        async lease(machine, subject, body) { order.push(['lease', body.session]); const l = { machine_id: machine, desk: body.desk, session: body.session, owner: `user:${subject}`, kind: body.kind, created_at: new Date().toISOString() }; leases.set(`${machine} ${body.desk}`, l); return l; },
        async get(machine, desk) { return leases.get(`${machine} ${desk}`) || null; },
        async act(machine, desk, _s, cmd) { return { machine_id: machine, desk, id: cmd.id, result: 'ack', data: {} }; },
        async end(machine, desk) { return leases.delete(`${machine} ${desk}`) ? { ended: true } : null; },
        status: () => ({ enabled: true }),
    };
}

(async () => {
    await check('off by default: no hold and no charge unless RUN_DESKTOP_BILLING=1', async () => {
        const off = createDesktopBilling({ config: loadConfig({}), db: null });
        assert.deepStrictEqual([loadConfig({}).billing.desktops, off.on, off.enabled], [false, false, false]);
        assert.strictEqual(off.charged({ kind: 'desktop' }, { trust: 'first-party' }), false);
        const half = createDesktopBilling({ config: loadConfig({ RUN_DESKTOP_BILLING: '1' }), db: null, log: { warn() {} } });
        assert.deepStrictEqual([half.on, half.enabled], [true, false], 'on without a Billing URL or secret: nothing is held, and nothing starts');
        assert.deepStrictEqual(await half.hold({ id: 'ses_x', owner: 'user:usr_x', ttl_s: 60 }), { wait: true });
    });

    const clock = { offset: 0 };
    const billing = fakeBilling(clock);
    const billingUrl = await new Promise((r) => billing.server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${billing.server.address().port}`)));
    const order = [];
    const desks = fakeDesks(order);
    const t = await boot({ appOpts: { desks }, env: { RUN_DESKTOP_BILLING: '1', RUN_BILLING_URL: billingUrl, OV_OAUTH_CLIENT_SECRET: 'run-test-secret' } });
    t.clock.offset = 0;
    Object.defineProperty(clock, 'offset', { get: () => t.clock.offset });
    const { sessions } = t.app.locals;
    const as = (subject) => ({ token: t.network.signUser({ subject }) });
    const open = async (subject, body) => {
        const r = await t.call('POST', '/api/v1/sessions', { ...as(subject), body: { kind: 'desktop', ...body } });
        assert.strictEqual(r.status, 201, r.text);
        await sessions.tick();
        return sessions.get(r.json.id);
    };
    const billed = (id) => billing.calls.filter((c) => c.path.includes(id.slice(-26)) || (c.body && String(c.body.idempotency_key || '').includes(id)));

    await check('a desktop on OpenVibe\'s machines is held at the person\'s own price before its desk is leased', async () => {
        const ada = ids.newId('user');
        order.length = 0;
        billing.calls.length = 0;
        const s = await open(ada, { ttl_s: 1800 });
        assert.strictEqual(s.state, 'running');
        assert.deepStrictEqual(billing.calls.map((c) => [c.method, c.path]), [['GET', `/internal/credits/prices/${ada}`], ['POST', '/internal/credits/holds']]);
        const hold = billing.calls[1].body;
        assert.deepStrictEqual([hold.subject, hold.max_nano_usd, hold.rate_version, hold.service, hold.idempotency_key], [{ type: 'user', id: ada }, '50000000', 'computer-second@1', 'run', `run-desktop:${s.id}`],
            'half an hour at 10¢ an hour is 5¢, held from the person\'s own Balance');
        assert.match(billing.calls[1].auth, /^Bearer /, 'Run\'s own service token');
        assert.deepStrictEqual(order, [['lease', s.id]], 'the desk is leased only after the hold');
        assert.deepStrictEqual([Number(s.billing_hour_nano), Number(s.billing_hold_nano)], [Number(HOUR), 50_000_000], 'the price is kept with the session');
    });

    await check('it ends: the minutes actually metered are settled, never more than the hold', async () => {
        const bea = ids.newId('user');
        billing.state.leaseMs = 10_000;
        const s = await open(bea, { ttl_s: 1800 });
        billing.state.leaseMs = 300_000;
        assert.strictEqual(s.state, 'running');
        t.clock.offset += 150_500;   // two and a half minutes of desk time
        await sessions.tick();
        assert.ok(billing.calls.some((c) => c.path.endsWith('/extend') && c.body.add_nano_usd === '0'), 'a short hold lease is renewed while the desk runs');
        const ended = await sessions.finish(await sessions.get(s.id), 'ended', 'done');
        const settle = billing.calls.filter((c) => c.path.endsWith('/settle')).at(-1);
        assert.ok(settle, 'settled at the end');
        assert.strictEqual(settle.path, `/internal/credits/holds/${ended.billing_hold_id}/settle`);
        const usage = (await t.db.many('SELECT envelope FROM run_usage_outbox')).map((r) => (typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope)).filter((u) => u.id.startsWith(`run:${s.id}:`));
        const seconds = usage.reduce((n, u) => n + u.quantity, 0);
        assert.ok(seconds >= 150.5 && seconds < 151.5, `about two and a half minutes metered (${seconds} s)`);
        const ms = settle.body.usage.input_tokens;
        assert.deepStrictEqual([ms, settle.body.retail.version, settle.body.idempotency_key], [Math.round(seconds * 1000), 'computer-second@1', `run-desktop-settle:${s.id}`], 'the same seconds as the usage readings');
        const exact = (BigInt(ms) * HOUR + 3_599_999n) / 3_600_000n;
        assert.strictEqual(chargeOf(settle.body), exact, 'Billing\'s own arithmetic charges exactly the metered time at 10¢ an hour');
        assert.ok(exact > 400_000n && exact < 50_000_000n, 'about 0.42¢, far under the 5¢ held');
        const row = await sessions.get(s.id);
        assert.deepStrictEqual([BigInt(row.billing_charged_nano), row.billing_settled_at != null], [exact, true]);
        const again = billing.calls.length;
        await sessions.tick();
        assert.strictEqual(billing.calls.length, again, 'settled once');
    });

    await check('a settle Billing cannot take now is tried again with the same key', async () => {
        const cai = ids.newId('user');
        const s = await open(cai, { ttl_s: 600 });
        t.clock.offset += 60_000;
        billing.state.down = true;
        await sessions.finish(await sessions.get(s.id), 'ended', 'done');
        assert.strictEqual((await sessions.get(s.id)).billing_settled_at, null, 'not marked settled while Billing is down');
        billing.state.down = false;
        await sessions.tick();
        const settles = billing.calls.filter((c) => c.path.endsWith('/settle') && c.body.idempotency_key === `run-desktop-settle:${s.id}`);
        assert.strictEqual(settles.length, 2);
        assert.deepStrictEqual(settles[0].body, settles[1].body, 'the retry is the same request');
        assert.ok((await sessions.get(s.id)).billing_settled_at != null);
    });

    await check('not enough Vibes: the desktop does not start, and says why', async () => {
        const dan = ids.newId('user');
        billing.state.broke.add(dan);
        order.length = 0;
        const s = await open(dan, { ttl_s: 3600 });
        assert.deepStrictEqual([s.state, s.end_reason], ['ended', 'failed']);
        assert.match(s.end_detail, /Not enough Vibes.*\$0\.10 for 60 minutes.*only the minutes used/);
        assert.deepStrictEqual(order, [], 'no desk was leased');
    });

    await check('Billing unreachable at the hold: the desktop waits, nothing starts unpaid', async () => {
        const eve = ids.newId('user');
        billing.state.down = true;
        order.length = 0;
        const s = await open(eve, { ttl_s: 600 });
        assert.deepStrictEqual([s.state, s.billing_hold_id], ['placing', null]);
        assert.deepStrictEqual(order, []);
        billing.state.down = false;
        t.clock.offset += 5_100;   // the host list is kept five seconds
        await sessions.tick();
        assert.strictEqual((await sessions.get(s.id)).state, 'running', 'it starts once the hold is taken');
        await sessions.finish(await sessions.get(s.id), 'ended', 'done');
    });

    await check('paying is not open to this person yet: the desktop runs free, as Pricing says today', async () => {
        const fay = ids.newId('user');
        billing.state.closed.add(fay);
        const s = await open(fay, { ttl_s: 600 });
        assert.deepStrictEqual([s.state, s.billing_hold_id], ['running', null]);
        await sessions.finish(s, 'ended', 'done');
        assert.strictEqual(billed(s.id).filter((c) => c.path.endsWith('/settle')).length, 0, 'nothing to settle');
    });

    await check('your own machine is free: no price read and no hold', async () => {
        const gus = ids.newId('user');
        const hosts = desks.hosts;
        desks.hosts = async () => [{ machine_id: OWN, trust: 'user-owned', shared: false, online: true, free: 1, kinds: ['desktop'] }];
        const before = billing.calls.length;
        const s = await open(gus, { ttl_s: 600, machine: OWN });
        desks.hosts = hosts;
        assert.strictEqual(s.state, 'running');
        await sessions.finish(s, 'ended', 'done');
        assert.strictEqual(billing.calls.length, before);
    });

    await t.close();
    billing.server.close();
    done();
})();
