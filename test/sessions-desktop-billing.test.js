'use strict';
/**
 * Desktops billed for the minutes they ran (plan 281, server/sessions/billing.js): a desktop on OpenVibe's machines is
 * held at Billing at the person's own approved price before its desk is leased, kept alive while it runs, and settled
 * for the metered desk time when it ends. A fake Billing answers the way Billing does: every request and answer checked
 * against the released contracts, one hold per key (a replay with another fingerprint is a conflict), leases that lapse,
 * settles charged with Billing's own arithmetic and replayed by key.
 *
 *   node test/sessions-desktop-billing.test.js
 *
 * The review's three groups are the checks named quote-hold-replay, hold-lifecycle and settlement-and-fairness.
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
const COMMUNITY = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2D';
const HOUR = 100_000_000n;   // 10¢ an hour, in nano-USD

function fakeBilling(clock) {
    const calls = [];
    const holds = new Map();     // hold id → { key, fingerprint, max, status, lease, settled }
    const byKey = new Map();     // idempotency key → hold id
    const state = { broke: new Set(), closed: new Set(), down: false, leaseMs: 300_000, price: new Map(), lose: new Set(), cut: new Set(), short: false, extendDown: false, releaseDown: false, settleDown: new Set(), settleAnswer: null, extendMs: null };
    const at = () => Date.now() + clock.offset;
    const lapse = (h) => { if ((h.status === 'active' || h.status === 'extended') && h.lease <= at()) h.status = 'expired'; return h; };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : null;
            calls.push({ method: req.method, path: req.url, body, auth: req.headers.authorization });
            const send = (status, doc, schema) => {
                if (schema) assert.ok(contracts.validate(schema, doc).valid, `the fake answers ${schema}`);
                // A lost reply: Billing did the work, the answer never arrives.
                const op = req.method === 'POST' ? (req.url.split('/').pop() === 'holds' ? 'create' : req.url.split('/').pop()) : 'price';
                if (state.lose.has(op)) { state.lose.delete(op); return req.socket.destroy(); }
                const text = JSON.stringify(doc);
                // A reply cut off on the way: Billing did the work and its status arrived, but its body never did.
                if (state.cut.has(op)) {
                    state.cut.delete(op);
                    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
                    return res.write(text.slice(0, 8), () => req.socket.destroy());
                }
                res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(text);
            };
            if (state.down) return send(503, { code: 'billing.frozen' });
            const price = /^\/internal\/credits\/prices\/(usr_[0-9A-Z]+)$/.exec(req.url);
            if (req.method === 'GET' && price) return send(200, { subject: price[1], prices: [{ item: 'computer.hour', kind: 'unit_price_nano', unit: 'hour', value: String(state.price.get(price[1]) ?? HOUR) }, { item: 'ai.gpu', kind: 'margin_percent', unit: null, value: '5' }] });
            if (req.method === 'POST' && req.url === '/internal/credits/holds') {
                const v = contracts.validate('billing.credit-hold-create-request@1', body);
                if (!v.valid) return send(400, { code: 'contract', errors: v.errors });
                if (state.broke.has(body.subject.id)) return send(402, { code: 'billing.insufficient_funds' });
                if (state.closed.has(body.subject.id)) return send(503, { code: 'billing.not_enabled' });
                let id = byKey.get(body.idempotency_key);
                if (id && holds.get(id).fingerprint !== body.request_fingerprint) return send(409, { code: 'billing.idempotency_conflict' });
                if (!id) {
                    id = `hld_${ids.ulid()}`;
                    byKey.set(body.idempotency_key, id);
                    holds.set(id, { key: body.idempotency_key, fingerprint: body.request_fingerprint, max: BigInt(body.max_nano_usd), status: 'active', lease: at() + state.leaseMs, subject: body.subject.id });
                }
                const h = holds.get(id);
                const held = state.short ? h.max / 2n : h.max;
                return send(201, { hold_id: id, held_nano_usd: String(held), available_nano_usd: '900000000', lease_expires_at: new Date(h.lease).toISOString() }, 'billing.credit-hold-create-result@1');
            }
            const op = /^\/internal\/credits\/holds\/([^/]+)\/(extend|settle|release)$/.exec(req.url);
            if (req.method === 'POST' && op) {
                const h = holds.get(op[1]);
                if (!h) return send(404, { code: 'billing.hold_not_found' });
                lapse(h);
                if (op[2] === 'extend') {
                    assert.ok(contracts.validate('billing.credit-hold-extend-request@1', body).valid);
                    if (state.extendDown) return send(503, { code: 'billing.frozen' });
                    if (h.status !== 'active' && h.status !== 'extended') return send(409, { code: 'billing.hold_terminal' });
                    // extendMs: as Billing's extendHold does, the lease becomes the later of its own and a minute from now.
                    h.lease = state.extendMs == null ? at() + state.leaseMs : Math.max(h.lease, at() + state.extendMs); h.status = 'extended';
                    return send(200, { hold_id: op[1], lease_expires_at: new Date(h.lease).toISOString(), status: 'extended' });
                }
                if (op[2] === 'release') {
                    if (state.releaseDown) return send(503, { code: 'billing.frozen' });
                    if (h.status !== 'active' && h.status !== 'extended') return send(409, { code: 'billing.hold_terminal' });
                    h.status = 'released';
                    return send(200, { hold_id: op[1], released_nano_usd: String(h.max) }, 'billing.credit-hold-release-result@1');
                }
                const v = contracts.validate('billing.credit-hold-settle-request@1', body);
                if (!v.valid) return send(400, { code: 'contract', errors: v.errors });
                if (state.settleDown.has(op[1])) return send(503, { code: 'billing.frozen' });
                if (h.settled && h.settled.key === body.idempotency_key) return send(200, h.settled.answer);
                if (h.status !== 'active' && h.status !== 'extended') return send(409, { code: 'billing.hold_terminal' });
                const charge = chargeOf(body);
                const answer = state.settleAnswer ? state.settleAnswer(charge, h) : { charge_nano_usd: String(charge), released_nano_usd: String(h.max - charge), journal_id: `txn_${ids.ulid()}` };
                h.status = 'settled'; h.settled = { key: body.idempotency_key, answer };
                return send(200, answer);
            }
            send(404, { code: 'not_found' });
        });
    });
    return { calls, state, holds, server, lapse };
}

/** What Billing's settleHold charges: ceil(tokens × rate / 1e6) per component, plus the per-request part. */
function chargeOf(body) {
    const units = BigInt(body.usage.input_tokens);
    const rate = BigInt(body.retail.nano_usd_per_m.input);
    return (units * rate + 999_999n) / 1_000_000n + BigInt(body.retail.per_request_nano_usd);
}

function fakeDesks(order) {
    const leases = new Map();
    const refuse = new Set();
    return {
        enabled: true, note: 'a fake Bot', leases, refuse,
        async hosts(_subject, kind) { return kind === 'desktop' ? [{ machine_id: OPENVIBE, trust: 'first-party', shared: true, online: true, free: 4, kinds: ['desktop'] }] : []; },
        async lease(machine, subject, body) {
            if (refuse.has(machine)) throw Object.assign(new Error('busy'), { code: 'bot.machine_busy' });
            order.push(['lease', body.session]);
            const l = { machine_id: machine, desk: body.desk, session: body.session, owner: `user:${subject}`, kind: body.kind, created_at: new Date().toISOString() };
            leases.set(`${machine} ${body.desk}`, l);
            return l;
        },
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
    const t = await boot({ appOpts: { desks }, env: { RUN_DESKTOP_BILLING: '1', RUN_BILLING_URL: billingUrl, OV_OAUTH_CLIENT_SECRET: 'run-test-secret', RUN_BILLING_TIMEOUT_MS: '2000' } });
    t.clock.offset = 0;
    Object.defineProperty(clock, 'offset', { get: () => t.clock.offset });
    const { sessions } = t.app.locals;
    const as = (subject) => ({ token: t.network.signUser({ subject }) });
    const ask = (subject, body, approve = HOUR) => t.call('POST', `/api/v1/sessions${approve == null ? '' : `?approved_hour_nano=${approve}`}`, { ...as(subject), body: { kind: 'desktop', ...body } });
    const open = async (subject, body, approve = HOUR) => {
        const r = await ask(subject, body, approve);
        assert.strictEqual(r.status, 201, r.text);
        await sessions.tick();
        return sessions.get(r.json.id);
    };
    const billed = (id) => billing.calls.filter((c) => c.path.includes(id.slice(-26)) || (c.body && String(c.body.idempotency_key || '').includes(id)));
    const holdOf = (row) => billing.lapse(billing.holds.get(row.billing_hold_id));
    const holdsFor = (subject) => [...billing.holds.values()].filter((h) => h.subject === subject);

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
        assert.deepStrictEqual([s.billing_state, Number(s.billing_max_hour_nano), Number(s.billing_hour_nano), Number(s.billing_hold_nano)], ['held', Number(HOUR), Number(HOUR), 50_000_000], 'the approval and the quote are kept with the session');
        assert.strictEqual(s.billing_receipt.hold_id, s.billing_hold_id, 'Billing\'s receipt is kept');
        await sessions.finish(s, 'ended', 'done');
    });

    // ── quote-hold-replay ────────────────────────────────────────────────────────────────────────────────────────
    await check('quote-hold-replay: without the person\'s own approval of the price, nothing is held and no paid desk starts', async () => {
        const bo = ids.newId('user');
        order.length = 0;
        const before = billing.calls.length;
        const s = await open(bo, { ttl_s: 600 }, null);
        assert.deepStrictEqual([s.state, s.end_reason], ['ended', 'failed']);
        assert.match(s.end_detail, /approve its price/);
        assert.deepStrictEqual([billing.calls.length, order], [before, []], 'no price read, no hold, no desk');
        const svc = await t.call('POST', `/api/v1/sessions?approved_hour_nano=${HOUR}`, { cap: ['run.session.create'], sub: 'svc:actor', headers: { 'X-OV-Subject': bo }, body: { kind: 'desktop' } });
        assert.deepStrictEqual([svc.status, svc.json.code], [403, 'run.session.consent_person_only'], 'a service never approves spending for the person');
        const browser = await t.call('POST', `/api/v1/sessions?approved_hour_nano=${HOUR}`, { ...as(bo), body: { kind: 'browser' } });
        assert.strictEqual(browser.status, 422);
        const bad = await t.call('POST', '/api/v1/sessions?approved_hour_nano=ten', { ...as(bo), body: { kind: 'desktop' } });
        assert.strictEqual(bad.status, 422);
        const key = `approve-${ids.ulid()}`;
        const first = await ask(bo, { idempotency_key: key }, HOUR);
        const other = await ask(bo, { idempotency_key: key }, HOUR * 2n);
        assert.deepStrictEqual([first.status, other.status], [201, 409], 'a repeat with another approval is another request');
        await sessions.tick();
        await sessions.finish(await sessions.get(first.json.id), 'ended', 'done');
    });

    await check('quote-hold-replay: a price above the one approved holds nothing and says the new price', async () => {
        const cy = ids.newId('user');
        billing.state.price.set(cy, HOUR * 2n);
        order.length = 0;
        const s = await open(cy, { ttl_s: 600 });
        assert.deepStrictEqual([s.state, s.end_reason], ['ended', 'failed']);
        assert.match(s.end_detail, /\$0\.20 an hour, more than the \$0\.10 you approved/);
        assert.deepStrictEqual([holdsFor(cy).length, order], [0, []]);
        const cheaper = ids.newId('user');
        billing.state.price.set(cheaper, HOUR / 2n);
        const c = await open(cheaper, { ttl_s: 3600 });
        assert.deepStrictEqual([c.state, Number(c.billing_hour_nano), Number(c.billing_hold_nano)], ['running', Number(HOUR / 2n), Number(HOUR / 2n)], 'a lower price is held at the lower price');
        await sessions.finish(c, 'ended', 'done');
    });

    await check('quote-hold-replay: a lost hold reply is asked again with the same request, even if the price moved meanwhile', async () => {
        const di = ids.newId('user');
        billing.state.lose.add('create');
        const s = await open(di, { ttl_s: 600 });
        assert.deepStrictEqual([s.state, s.billing_state, s.billing_hold_id], ['placing', 'quoted', null], 'the quote is written down before Billing is asked');
        assert.strictEqual(holdsFor(di).length, 1, 'Billing took the hold; its reply was lost');
        await sessions.tick();   // the pass the create kicked off, and one more: neither asks again before its turn
        const waiting = await sessions.get(s.id);
        assert.deepStrictEqual([waiting.state, waiting.billing_state, billed(s.id).filter((c) => c.path === '/internal/credits/holds').length], ['placing', 'quoted', 1],
            'a hold ask that got no answer waits its turn; no desk starts meanwhile');
        billing.state.price.set(di, HOUR / 4n);   // a new price read now must not make a second, different hold
        t.clock.offset += 5_100;
        await sessions.tick();
        const after = await sessions.get(s.id);
        assert.deepStrictEqual([after.state, after.billing_state, Number(after.billing_hour_nano)], ['running', 'held', Number(HOUR)], 'the same quote, the same hold');
        assert.strictEqual(holdsFor(di).length, 1);
        const asks = billed(s.id).filter((c) => c.path === '/internal/credits/holds');
        assert.deepStrictEqual(asks[0].body, asks[1].body, 'the very same request both times');
        await sessions.finish(after, 'ended', 'done');
    });

    await check('quote-hold-replay: a hold reply cut off after its status is no answer: the desktop waits and the same request is asked again', async () => {
        const dora = ids.newId('user');
        billing.state.cut.add('create');
        order.length = 0;
        const s = await open(dora, { ttl_s: 600 });
        assert.deepStrictEqual([s.state, s.end_reason, s.billing_state, order], ['placing', null, 'quoted', []], 'a reply that never arrived does not end the desktop, and no desk starts on it');
        assert.strictEqual(holdsFor(dora).length, 1, 'Billing took the hold; its reply was cut off');
        t.clock.offset += 5_100;
        await sessions.tick();
        const after = await sessions.get(s.id);
        assert.deepStrictEqual([after.state, after.billing_state, holdsFor(dora).length, holdOf(after).status], ['running', 'held', 1, 'active'], 'the same hold, once');
        const asks = billed(s.id).filter((c) => c.path === '/internal/credits/holds');
        assert.deepStrictEqual([asks.length, asks[0].body], [2, asks[1].body], 'the very same request both times');
        await sessions.finish(after, 'ended', 'done');
    });

    await check('quote-hold-replay: a hold whose local write failed is recovered from Billing, not taken twice', async () => {
        const el = ids.newId('user');
        const maybe = t.db.maybe;
        let failed = 0;
        t.db.maybe = function (sql, args) {
            if (!failed && /billing_hold_id = \$/.test(sql) && Array.isArray(args) && args.includes('held')) { failed++; return Promise.reject(Object.assign(new Error('the write was lost'), { code: '08006' })); }
            return maybe.apply(this, arguments);
        };
        try {
            const s = await open(el, { ttl_s: 600 });
            assert.deepStrictEqual([failed, s.state, s.billing_state], [1, 'placing', 'quoted'], 'no desk on a hold Run did not write down');
            await sessions.tick();
            const waiting = await sessions.get(s.id);
            assert.deepStrictEqual([waiting.state, waiting.billing_state, waiting.billing_attempts], ['placing', 'quoted', 1], 'it waits its turn, and is not asked again at once');
            t.clock.offset += 5_100;
            await sessions.tick();
            const after = await sessions.get(s.id);
            assert.deepStrictEqual([after.state, after.billing_state, holdsFor(el).length], ['running', 'held', 1]);
            await sessions.finish(after, 'ended', 'done');
        } finally { t.db.maybe = maybe; }
    });

    await check('quote-hold-replay: a receipt that does not hold the full quote never starts the desk, and its hold goes back', async () => {
        const fi = ids.newId('user');
        billing.state.short = true;
        order.length = 0;
        const s = await open(fi, { ttl_s: 600 });
        billing.state.short = false;
        assert.deepStrictEqual([s.state, s.end_reason, order], ['ended', 'failed', []]);
        assert.match(s.end_detail, /did not hold the amount quoted/);
        assert.deepStrictEqual([s.billing_state, holdsFor(fi)[0].status], ['released', 'released'], 'what Billing held is given back');
    });

    // ── hold-lifecycle ───────────────────────────────────────────────────────────────────────────────────────────
    await check('hold-lifecycle: Stop while the hold\'s reply was lost gives that hold back', async () => {
        const gi = ids.newId('user');
        billing.state.lose.add('create');
        const s = await open(gi, { ttl_s: 600 });
        assert.deepStrictEqual([s.state, s.billing_state], ['placing', 'quoted']);
        await sessions.tick();
        const waiting = await sessions.get(s.id);
        assert.deepStrictEqual([waiting.state, waiting.billing_state], ['placing', 'quoted'], 'still waiting its turn when Stop comes');
        const end = await t.call('POST', `/api/v1/sessions/${s.id}/end`, as(gi));
        assert.strictEqual(end.status, 200, end.text);
        const row = await sessions.get(s.id);
        assert.deepStrictEqual([row.state, row.billing_state, Number(row.billing_charged_nano)], ['ended', 'released', 0]);
        assert.deepStrictEqual(holdsFor(gi).map((h) => h.status), ['released'], 'Billing holds nothing for it any more');
    });

    await check('hold-lifecycle: a waiting desktop keeps its hold alive, so it never starts on a lapsed one', async () => {
        const ha = ids.newId('user');
        billing.state.leaseMs = 20_000;
        desks.refuse.add(OPENVIBE);
        const s = await open(ha, { ttl_s: 600 });
        assert.deepStrictEqual([s.state, s.billing_state], ['placing', 'held'], 'held, but no machine took it yet');
        t.clock.offset += 15_000;
        await sessions.tick();
        t.clock.offset += 15_000;   // past the first lease
        desks.refuse.delete(OPENVIBE);
        await sessions.tick();
        const after = await sessions.get(s.id);
        billing.state.leaseMs = 300_000;
        assert.strictEqual(after.state, 'running');
        assert.notStrictEqual(holdOf(after).status, 'expired', 'the hold was extended while it waited');
        await sessions.finish(after, 'ended', 'done');
        assert.strictEqual((await sessions.get(s.id)).billing_state, 'settled');
    });

    await check('hold-lifecycle: a running desktop\'s hold is extended once in a while, not on every tick', async () => {
        const kim = ids.newId('user');
        billing.state.extendMs = 60_000;   // Billing's extendHold: GREATEST(lease, now + 1 minute)
        try {
            const s = await open(kim, { ttl_s: 1800 });
            assert.strictEqual(s.state, 'running');
            const extends_ = () => billing.calls.filter((c) => c.path === `/internal/credits/holds/${s.billing_hold_id}/extend`).length;
            t.clock.offset += 275_000;   // 25 s of its five-minute lease left
            await sessions.tick();
            assert.strictEqual(extends_(), 1, 'extended as its lease runs low');
            for (let i = 0; i < 5; i++) { t.clock.offset += 2_000; await sessions.tick(); }
            assert.strictEqual(extends_(), 1, 'a minute from Billing is not asked for again two seconds later');
            t.clock.offset += 18_000;   // 32 s of that minute left
            await sessions.tick();
            assert.strictEqual(extends_(), 1);
            t.clock.offset += 4_000;    // 28 s left
            await sessions.tick();
            assert.strictEqual(extends_(), 2, 'and again before it runs low');
            assert.strictEqual((await sessions.get(s.id)).state, 'running');
            await sessions.finish(await sessions.get(s.id), 'ended', 'done');
            assert.strictEqual((await sessions.get(s.id)).billing_state, 'settled');
        } finally { billing.state.extendMs = null; }
    });

    await check('hold-lifecycle: waiting desktops whose holds Billing closed do not keep a running desktop\'s hold from being extended', async () => {
        const waiting = Array.from({ length: 20 }, () => ids.newId('user'));
        const runner = ids.newId('user');
        const hosts = desks.hosts;
        billing.state.leaseMs = 100_000;
        desks.refuse.add(OPENVIBE);
        try {
            const w = [];
            for (const who of waiting) w.push(await open(who, { ttl_s: 1800 }));
            assert.deepStrictEqual([...new Set(w.map((r) => `${r.state} ${r.billing_state}`))], ['placing held'], 'held, but no machine took them yet');
            desks.refuse.delete(OPENVIBE);
            billing.state.leaseMs = 300_000;
            desks.hosts = async (subject, kind) => (subject === runner ? hosts(subject, kind) : []);   // no room for the twenty
            const r = await open(runner, { ttl_s: 1800 });
            assert.strictEqual(r.state, 'running');
            for (const row of w) holdOf(row).status = 'expired';   // Billing closed them meanwhile
            const lease = holdOf(r).lease;
            t.clock.offset += 280_000;   // the running desktop's lease is due for its extension
            await sessions.tick();
            await sessions.tick();
            await sessions.tick();
            assert.ok(holdOf(r).lease > lease, 'the running desktop\'s hold was extended');
            assert.strictEqual(holdOf(r).status, 'extended');
            for (const row of w) {
                const after = await sessions.get(row.id);
                assert.deepStrictEqual([after.state, after.end_reason, after.billing_state, after.billing_charged_nano == null ? null : Number(after.billing_charged_nano)], ['ended', 'failed', 'released', 0], 'a waiting desktop whose hold is gone ends, nothing charged');
                assert.match(after.end_detail, /hold closed before the desktop started/);
            }
            await sessions.finish(await sessions.get(r.id), 'ended', 'done');
            assert.strictEqual((await sessions.get(r.id)).billing_state, 'settled');
        } finally { desks.hosts = hosts; desks.refuse.delete(OPENVIBE); billing.state.leaseMs = 300_000; }
    });

    await check('hold-lifecycle: waiting desktops whose extensions keep failing do not keep a running desktop from being stopped before its hold runs out', async () => {
        const waiting = Array.from({ length: 20 }, () => ids.newId('user'));
        const runner = ids.newId('user');
        const hosts = desks.hosts;
        billing.state.leaseMs = 100_000;
        desks.refuse.add(OPENVIBE);
        const w = [];
        try {
            for (const who of waiting) w.push(await open(who, { ttl_s: 1800 }));
            assert.deepStrictEqual([...new Set(w.map((r) => `${r.state} ${r.billing_state}`))], ['placing held'], 'held, but no machine took them yet');
            desks.refuse.delete(OPENVIBE);
            billing.state.leaseMs = 300_000;
            desks.hosts = async (subject, kind) => (subject === runner ? hosts(subject, kind) : []);   // busy machines for the twenty
            const r = await open(runner, { ttl_s: 1800 });
            assert.strictEqual(r.state, 'running');
            billing.state.extendDown = true;   // Billing answers 503 to every extension
            t.clock.offset += 290_000;   // 10 s of the running desktop's lease left; the twenty's leases are older still
            await sessions.tick();
            billing.state.extendDown = false;
            const after = await sessions.get(r.id);
            assert.deepStrictEqual([after.state, after.end_reason], ['ended', 'failed'], 'the running desktop is stopped before its hold runs out, not left behind the twenty');
            assert.match(after.end_detail, /hold could not be kept/);
            assert.deepStrictEqual([after.billing_state, holdOf(after).status], ['settled', 'settled'], 'its minutes are charged on the hold still alive');
            for (const row of w) assert.strictEqual((await sessions.get(row.id)).state, 'placing', 'a waiting desktop still waits: a failed extension is no reason to end it');
        } finally {
            billing.state.extendDown = false; desks.hosts = hosts; desks.refuse.delete(OPENVIBE); billing.state.leaseMs = 300_000;
            for (const row of w) await sessions.finish(await sessions.get(row.id), 'ended', 'done');
        }
    });

    await check('hold-lifecycle: gives-back Billing cannot take wait their turn and do not keep a running desktop\'s hold from being extended', async () => {
        const fallen = Array.from({ length: 20 }, () => ids.newId('user'));
        const runner = ids.newId('user');
        const hosts = desks.hosts;
        const choices = require('../server/placement-choices').createPlacementChoices({ db: t.db });
        for (const who of fallen) await choices.set(who, true);   // community hosts allowed
        desks.hosts = async (subject, kind) => (subject === runner ? hosts(subject, kind) : [{ machine_id: OPENVIBE, trust: 'first-party', shared: true, online: true, free: 4, kinds: ['desktop'] },
            { machine_id: COMMUNITY, trust: 'community', shared: true, online: true, free: 20, kinds: ['desktop'] }]);
        billing.state.leaseMs = 100_000;
        billing.state.releaseDown = true;   // Billing answers 503 to every give-back
        desks.refuse.add(OPENVIBE);
        const f = [];
        try {
            for (const who of fallen) f.push(await open(who, { ttl_s: 1800 }));
            await sessions.tick();
            assert.deepStrictEqual([...new Set(await Promise.all(f.map(async (row) => { const a = await sessions.get(row.id); return `${a.state} ${a.machine === COMMUNITY} ${a.billing_state}`; })))], ['running true held'], 'fell back to a community host; the hold could not be given back yet');
            desks.refuse.delete(OPENVIBE);
            billing.state.leaseMs = 300_000;
            const r = await open(runner, { ttl_s: 1800 });
            assert.strictEqual(r.state, 'running');
            const lease = holdOf(r).lease;
            const releases = () => billing.calls.filter((c) => c.path.endsWith('/release')).length;
            const before = releases();
            t.clock.offset += 280_000;   // the running desktop's lease is due for its extension
            await sessions.tick();
            assert.ok(holdOf(r).lease > lease, 'the running desktop\'s hold was extended');
            assert.strictEqual(holdOf(r).status, 'extended');
            assert.ok(releases() - before <= 19, 'the running desktop went first in the lane');
            await sessions.tick();   // the twentieth, behind the running desktop on the tick before
            const again = releases();
            await sessions.tick();
            assert.strictEqual(releases(), again, 'a give-back Billing could not take waits its turn, not every tick');
            await sessions.finish(await sessions.get(r.id), 'ended', 'done');
            assert.strictEqual((await sessions.get(r.id)).billing_state, 'settled');
            billing.state.releaseDown = false;
            t.clock.offset += 15 * 60_000;
            await sessions.tick();
            for (const row of f) assert.strictEqual((await sessions.get(row.id)).billing_state, 'released', 'in its turn, the hold is given back');
        } finally {
            billing.state.releaseDown = false; desks.hosts = hosts; desks.refuse.delete(OPENVIBE); billing.state.leaseMs = 300_000;
            for (const row of f) { const a = await sessions.get(row.id); if (a.state !== 'ended') await sessions.finish(a, 'ended', 'done'); }
        }
    });

    await check('hold-lifecycle: a hold Billing closed stops the running desk before it runs unpaid', async () => {
        const io = ids.newId('user');
        const s = await open(io, { ttl_s: 1800 });
        assert.strictEqual(s.state, 'running');
        holdOf(s).status = 'expired';
        holdOf(s).lease = 0;
        t.clock.offset += 271_000;   // the hold's lease is due for its extension (under half a minute left)
        await sessions.tick();
        const after = await sessions.get(s.id);
        assert.deepStrictEqual([after.state, after.end_reason], ['ended', 'failed']);
        assert.match(after.end_detail, /hold could not be kept/);
        assert.strictEqual(desks.leases.has(`${s.machine} ${s.desk}`), false, 'the desk was ended');
        assert.strictEqual(after.billing_state, 'unresolved', 'the minutes it ran could not be charged: kept for a person to look at');
        assert.strictEqual(after.billing_charged_nano, null);
    });

    await check('hold-lifecycle: extensions that keep failing stop the desk with under 15 s of hold left', async () => {
        const ju = ids.newId('user');
        billing.state.leaseMs = 40_000;
        const s = await open(ju, { ttl_s: 1800 });
        billing.state.leaseMs = 300_000;
        billing.state.extendDown = true;
        t.clock.offset += 10_000;
        await sessions.tick();
        assert.strictEqual((await sessions.get(s.id)).state, 'running', '30 s left: tried again');
        t.clock.offset += 16_000;
        await sessions.tick();
        billing.state.extendDown = false;
        const after = await sessions.get(s.id);
        assert.deepStrictEqual([after.state, after.end_reason], ['ended', 'failed'], 'stopped before the hold runs out');
        assert.deepStrictEqual([after.billing_state, holdOf(after).status], ['settled', 'settled'], 'the minutes it ran are charged on the hold still alive');
    });

    await check('hold-lifecycle: a desk that fell back to a machine that does not charge gives its hold back at once', async () => {
        const ka = ids.newId('user');
        await require('../server/placement-choices').createPlacementChoices({ db: t.db }).set(ka, true);   // community hosts allowed
        const hosts = desks.hosts;
        desks.hosts = async () => [{ machine_id: OPENVIBE, trust: 'first-party', shared: true, online: true, free: 4, kinds: ['desktop'] },
            { machine_id: COMMUNITY, trust: 'community', shared: true, online: true, free: 1, kinds: ['desktop'] }];
        desks.refuse.add(OPENVIBE);
        try {
            const s = await open(ka, { ttl_s: 600 });
            assert.deepStrictEqual([s.state, s.machine], ['running', COMMUNITY]);
            await sessions.tick();
            const after = await sessions.get(s.id);
            assert.deepStrictEqual([after.state, after.billing_state, holdsFor(ka)[0].status], ['running', 'released', 'released'], 'a community host is not charged here; the hold is given back while it runs');
            await sessions.finish(after, 'ended', 'done');
        } finally { desks.hosts = hosts; desks.refuse.delete(OPENVIBE); }
    });

    // ── settlement-and-fairness ──────────────────────────────────────────────────────────────────────────────────
    await check('it ends: the minutes actually metered are settled, never more than the hold', async () => {
        const bea = ids.newId('user');
        billing.state.leaseMs = 10_000;
        const s = await open(bea, { ttl_s: 1800 });
        assert.strictEqual(s.state, 'running');
        billing.state.leaseMs = 300_000;
        t.clock.offset += 8_000;
        await sessions.tick();
        t.clock.offset += 142_500;   // two and a half minutes of desk time
        await sessions.tick();
        assert.ok(billing.calls.some((c) => c.path === `/internal/credits/holds/${s.billing_hold_id}/extend` && c.body.add_nano_usd === '0'), 'a short hold lease is renewed while the desk runs');
        const ended = await sessions.finish(await sessions.get(s.id), 'ended', 'done');
        const settle = billing.calls.filter((c) => c.path.endsWith('/settle')).at(-1);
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
        assert.deepStrictEqual([row.billing_state, BigInt(row.billing_charged_nano), row.billing_receipt.charge_nano_usd], ['settled', exact, String(exact)]);
        const again = billing.calls.length;
        await sessions.tick();
        assert.strictEqual(billing.calls.length, again, 'settled once');
    });

    await check('settlement-and-fairness: what is kept is Billing\'s own receipt, a partial one included', async () => {
        const la = ids.newId('user');
        const s = await open(la, { ttl_s: 600 });
        t.clock.offset += 60_000;
        billing.state.settleAnswer = (charge) => ({ charge_nano_usd: String(charge / 2n), released_nano_usd: '0', journal_id: `txn_${ids.ulid()}`, shortfall_nano_usd: String(charge - charge / 2n) });
        await sessions.finish(await sessions.get(s.id), 'ended', 'done');
        billing.state.settleAnswer = null;
        const row = await sessions.get(s.id);
        const answer = holdOf(row).settled.answer;
        assert.deepStrictEqual([row.billing_state, String(row.billing_charged_nano), String(row.billing_shortfall_nano), row.billing_receipt.journal_id],
            ['settled', answer.charge_nano_usd, answer.shortfall_nano_usd, answer.journal_id], 'Billing\'s charge and shortfall, not Run\'s own sum');
    });

    await check('settlement-and-fairness: an answer that is not a receipt is unresolved, never "settled"', async () => {
        const mo = ids.newId('user');
        const s = await open(mo, { ttl_s: 600 });
        t.clock.offset += 60_000;
        billing.state.settleAnswer = () => ({ ok: true });
        await sessions.finish(await sessions.get(s.id), 'ended', 'done');
        billing.state.settleAnswer = null;
        const row = await sessions.get(s.id);
        assert.deepStrictEqual([row.billing_state, row.billing_charged_nano, row.billing_receipt.reason, row.billing_receipt.answer], ['unresolved', null, 'billing.receipt_invalid', { ok: true }]);
        const over = ids.newId('user');
        const o = await open(over, { ttl_s: 600 });
        t.clock.offset += 60_000;
        billing.state.settleAnswer = (charge) => ({ charge_nano_usd: String(charge + 1n), released_nano_usd: '0', journal_id: `txn_${ids.ulid()}` });
        await sessions.finish(await sessions.get(o.id), 'ended', 'done');
        billing.state.settleAnswer = null;
        assert.strictEqual((await sessions.get(o.id)).billing_state, 'unresolved', 'a charge above what was asked is not taken as a receipt');
    });

    await check('settlement-and-fairness: a settle reply cut off after its status is asked again in its turn, and Billing\'s receipt is kept', async () => {
        const nell = ids.newId('user');
        const s = await open(nell, { ttl_s: 600 });
        t.clock.offset += 60_000;
        billing.state.cut.add('settle');
        await sessions.finish(await sessions.get(s.id), 'ended', 'done');
        const waiting = await sessions.get(s.id);
        assert.deepStrictEqual([waiting.billing_state, waiting.billing_charged_nano, waiting.billing_attempts], ['held', null, 1], 'no receipt arrived: not unresolved, tried again');
        assert.strictEqual(holdOf(waiting).status, 'settled', 'Billing did settle it');
        t.clock.offset += 5_100;
        await sessions.tick();
        const row = await sessions.get(s.id);
        const answer = holdOf(row).settled.answer;
        assert.deepStrictEqual([row.billing_state, String(row.billing_charged_nano), row.billing_receipt.journal_id], ['settled', answer.charge_nano_usd, answer.journal_id], 'Billing\'s one receipt, replayed by its key');
        const settles = billed(s.id).filter((c) => c.path.endsWith('/settle'));
        assert.deepStrictEqual([settles.length, settles[0].body], [2, settles[1].body], 'the retry is the same request');
    });

    await check('settlement-and-fairness: a hold already closed at the settle is unresolved, not "nothing charged"', async () => {
        const no = ids.newId('user');
        const s = await open(no, { ttl_s: 600 });
        t.clock.offset += 30_000;
        holdOf(s).status = 'released';
        await sessions.finish(await sessions.get(s.id), 'ended', 'done');
        const row = await sessions.get(s.id);
        assert.deepStrictEqual([row.billing_state, row.billing_charged_nano, row.billing_receipt.code], ['unresolved', null, 'billing.hold_terminal']);
        assert.ok(Number(row.billing_receipt.asked_nano_usd) > 0, 'what was owed is kept beside it');
    });

    await check('settlement-and-fairness: with the switch turned off, holds already taken are still settled', async () => {
        const ol = ids.newId('user');
        const s = await open(ol, { ttl_s: 600 });
        t.clock.offset += 60_000;
        billing.state.down = true;
        await sessions.finish(await sessions.get(s.id), 'ended', 'done');
        billing.state.down = false;
        const off = createDesktopBilling({ config: { ...t.config, billing: { ...t.config.billing, desktops: false } }, db: t.db, now: () => Date.now() + t.clock.offset, log: { warn() {} } });
        assert.deepStrictEqual([off.on, off.enabled, off.reachable], [false, false, true]);
        t.clock.offset += 5_100;
        assert.strictEqual(await off.settleDue(), 1);
        const row = await sessions.get(s.id);
        assert.strictEqual(row.billing_state, 'settled');
        assert.ok(BigInt(row.billing_charged_nano) > 0n);
    });

    await check('settlement-and-fairness: a settle Billing cannot take now is tried again with the same key, in its turn', async () => {
        const cai = ids.newId('user');
        const s = await open(cai, { ttl_s: 600 });
        t.clock.offset += 60_000;
        billing.state.down = true;
        await sessions.finish(await sessions.get(s.id), 'ended', 'done');
        const waiting = await sessions.get(s.id);
        assert.deepStrictEqual([waiting.billing_state, waiting.billing_attempts], ['held', 1], 'not marked settled while Billing is down');
        billing.state.down = false;
        t.clock.offset += 5_100;
        await sessions.tick();
        const settles = billing.calls.filter((c) => c.path.endsWith('/settle') && c.body.idempotency_key === `run-desktop-settle:${s.id}`);
        assert.strictEqual(settles.length, 2);
        assert.deepStrictEqual(settles[0].body, settles[1].body, 'the retry is the same request');
        assert.strictEqual((await sessions.get(s.id)).billing_state, 'settled');
    });

    await check('settlement-and-fairness: old settles that keep failing do not hold up a new one', async () => {
        const pi = ids.newId('user');
        const old = [];
        for (let i = 0; i < 21; i++) {
            const s = await open(pi, { ttl_s: 600 });
            assert.strictEqual(s.state, 'running');
            billing.state.settleDown.add(s.billing_hold_id);
            await sessions.finish(s, 'ended', 'done');
            old.push(s.id);
        }
        t.clock.offset += 5_100;
        await sessions.tick();   // they fail again, and wait longer
        const fresh = await open(ids.newId('user'), { ttl_s: 600 });
        billing.state.settleDown.add(fresh.billing_hold_id);
        await sessions.finish(fresh, 'ended', 'done');
        billing.state.settleDown.delete(fresh.billing_hold_id);
        t.clock.offset += 5_100;
        await sessions.tick();
        assert.strictEqual((await sessions.get(fresh.id)).billing_state, 'settled', 'settled in its turn, not after twenty that keep failing');
        for (const id of old) assert.strictEqual((await sessions.get(id)).billing_state, 'held', 'the old ones still wait their turn');
        billing.state.settleDown.clear();
    });

    await check('not enough Vibes: the desktop does not start, and says why', async () => {
        const dan = ids.newId('user');
        billing.state.broke.add(dan);
        order.length = 0;
        const s = await open(dan, { ttl_s: 3600 });
        assert.deepStrictEqual([s.state, s.end_reason, s.billing_state], ['ended', 'failed', 'refused']);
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
        assert.deepStrictEqual([s.state, s.billing_hold_id, s.billing_state], ['running', null, 'free']);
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
