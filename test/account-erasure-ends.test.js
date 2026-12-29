'use strict';
/**
 * ADR-033: what an account erasure ends (server/account-data.js). Every open session of the person ends in the
 * erasure, so nothing is placed, started, extended, metered or saved for them afterwards; a desktop whose money Billing
 * has not settled keeps only its row, from which Billing settles the minutes it ran and gives the rest of the hold back,
 * and the deleted accounts' sweep removes that row once its money and its desk are done. Their queued jobs end with
 * their run.job.cancelled, the agent step's end and the stream's `end`. A job submitted for them under a delegation Run
 * cached before the erasure is refused.
 *
 *   node test/account-erasure-ends.test.js
 */
const assert = require('assert');
const http = require('http');
const contracts = require('openvibe-contracts');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { testDb } = require('./helpers/db');

const OPENVIBE = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C';
const HOUR = 100_000_000n;   // 10¢ an hour, in nano-USD
const quiet = { log() {}, warn() {}, error() {} };

/** A Billing that holds, extends, settles and releases as Billing does, and can lose one hold reply. */
function fakeBilling(clock) {
    const calls = [];
    const holds = new Map();
    const byKey = new Map();
    const lose = new Set();
    const at = () => Date.now() + clock.offset;
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : null;
            calls.push({ method: req.method, path: req.url, body });
            const op = req.method === 'POST' ? (req.url.split('/').pop() === 'holds' ? 'create' : req.url.split('/').pop()) : 'price';
            const send = (status, doc) => {
                if (lose.has(op)) { lose.delete(op); return req.socket.destroy(); }
                res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(doc));
            };
            const price = /^\/internal\/credits\/prices\/(usr_[0-9A-Z]+)$/.exec(req.url);
            if (req.method === 'GET' && price) return send(200, { subject: price[1], prices: [{ item: 'computer.hour', kind: 'unit_price_nano', unit: 'hour', value: String(HOUR) }] });
            if (req.method === 'POST' && req.url === '/internal/credits/holds') {
                assert.ok(contracts.validate('billing.credit-hold-create-request@1', body).valid);
                let id = byKey.get(body.idempotency_key);
                if (!id) {
                    id = `hld_${ids.ulid()}`;
                    byKey.set(body.idempotency_key, id);
                    holds.set(id, { max: BigInt(body.max_nano_usd), status: 'active', lease: at() + 300_000, subject: body.subject.id });
                }
                const h = holds.get(id);
                return send(201, { hold_id: id, held_nano_usd: String(h.max), available_nano_usd: '900000000', lease_expires_at: new Date(h.lease).toISOString() });
            }
            const m = /^\/internal\/credits\/holds\/([^/]+)\/(extend|settle|release)$/.exec(req.url);
            if (req.method === 'POST' && m) {
                const h = holds.get(m[1]);
                if (!h) return send(404, { code: 'billing.hold_not_found' });
                if (h.status !== 'active' && h.status !== 'extended') return send(409, { code: 'billing.hold_terminal' });
                if (m[2] === 'extend') { h.lease = at() + 300_000; h.status = 'extended'; return send(200, { hold_id: m[1], lease_expires_at: new Date(h.lease).toISOString(), status: 'extended' }); }
                if (m[2] === 'release') { h.status = 'released'; return send(200, { hold_id: m[1], released_nano_usd: String(h.max) }); }
                assert.ok(contracts.validate('billing.credit-hold-settle-request@1', body).valid);
                const units = BigInt(body.usage.input_tokens);
                const charge = (units * BigInt(body.retail.nano_usd_per_m.input) + 999_999n) / 1_000_000n + BigInt(body.retail.per_request_nano_usd);
                h.status = 'settled'; h.charged = charge;
                return send(200, { charge_nano_usd: String(charge), released_nano_usd: String(h.max - charge), journal_id: `txn_${ids.ulid()}` });
            }
            send(404, { code: 'not_found' });
        });
    });
    return { calls, holds, lose, server };
}

/** A Bot with OpenVibe desktop hosts: every lease and profile command is written down. */
function fakeDesks() {
    const leases = new Map();
    const asked = [];
    return {
        enabled: true, note: 'a fake Bot', leases, asked,
        async hosts(_subject, kind) { return kind === 'desktop' ? [{ machine_id: OPENVIBE, trust: 'first-party', shared: true, online: true, free: 8, kinds: ['desktop'] }] : []; },
        async lease(machine, subject, body) {
            asked.push(['lease', body.session]);
            const l = { machine_id: machine, desk: body.desk, session: body.session, owner: `user:${subject}`, kind: body.kind, created_at: new Date().toISOString() };
            leases.set(`${machine} ${body.desk}`, l);
            return l;
        },
        async get(machine, desk) { return leases.get(`${machine} ${desk}`) || null; },
        async act(machine, desk, _s, cmd) { asked.push(['act', cmd.value && cmd.value.action]); return { machine_id: machine, desk, id: cmd.id, result: 'ack', data: {} }; },
        async end(machine, desk) { asked.push(['end', desk]); return leases.delete(`${machine} ${desk}`) ? { ended: true } : null; },
        status: () => ({ enabled: true }),
    };
}

(async () => {
    const clock = { offset: 0 };
    const billing = fakeBilling(clock);
    const billingUrl = await new Promise((r) => billing.server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${billing.server.address().port}`)));
    const desks = fakeDesks();
    const d = await testDb();
    // The app hands its events, stream and outbox to the account erasure (server/index.js passes such a function).
    let made = null;
    const t = await boot({
        db: d.db,
        appOpts: { desks, accountData: (deps) => { made = deps; return require('../server/account-data').create({ db: d.db, log: quiet, ...deps }); } },
        env: { RUN_DESKTOP_BILLING: '1', RUN_BILLING_URL: billingUrl, OV_OAUTH_CLIENT_SECRET: 'run-test-secret', RUN_BILLING_TIMEOUT_MS: '2000' },
    }).catch(async (e) => { billing.server.close(); await d.close(); throw e; });
    Object.defineProperty(clock, 'offset', { get: () => t.clock.offset });
    // Required after boot: boot() reloads the server modules, and these must be the app's own.
    const { create, sweepErased } = require('../server/account-data');
    const erasedSubjects = require('../server/jobs/erased-subjects');
    const store = require('../server/jobs/store');
    const { sessions, events, stream, outbox } = t.app.locals;
    const now = () => Date.now() + t.clock.offset;
    const accountData = () => create({ db: t.db, log: quiet, events, stream, outbox, now });
    const as = (subject) => ({ token: t.network.signUser({ subject }) });
    const open = async (subject, body = {}) => {
        const r = await t.call('POST', `/api/v1/sessions?approved_hour_nano=${HOUR}`, { ...as(subject), body: { kind: 'desktop', ttl_s: 1800, ...body } });
        assert.strictEqual(r.status, 201, r.text);
        await sessions.tick();
        return sessions.get(r.json.id);
    };
    const row = (id) => t.db.maybe('SELECT * FROM run_sessions WHERE id = $1', [id]);
    const holdOf = async (id) => billing.holds.get((await row(id)).billing_hold_id);
    const onHold = (r, op) => billing.calls.filter((c) => c.path === `/internal/credits/holds/${r.billing_hold_id}/${op}`);

    try {
        await check("an erased account's open desktops end in the erasure: nothing is placed, extended, metered or saved after it", async () => {
            assert.ok(made && made.events && made.stream && made.outbox, 'the app gave the erasure its events, stream and outbox');
            const ada = ids.newId('user');
            const bo = ids.newId('user');
            const running = await open(ada);
            assert.deepStrictEqual([running.state, running.billing_state], ['running', 'held'], 'set-up: a desktop running on a hold');
            // A second one still waiting: its hold reply was lost, so it waits quoted, the same request asked again later.
            billing.lose.add('create');
            const waiting = await open(ada);
            assert.deepStrictEqual([waiting.state, waiting.billing_state], ['placing', 'quoted'], 'set-up: a desktop waiting on its quote');
            const his = await open(bo);
            assert.strictEqual(his.state, 'running', "set-up: Bo's desktop runs");
            await t.db.exec("UPDATE run_sessions SET task_origins = '[\"https://ada.example\"]'::jsonb, task_id = $2 WHERE id = $1", [running.id, ids.newId('task')]);
            await t.db.exec(`INSERT INTO run_session_actions (session_id, command_id, kind, action, actor_kind, actor_subject, result, created_at)
                VALUES ($1, 'cmd_1', 'input', 'type', 'person', $2, 'ack', 1)`, [running.id, ada]);

            t.clock.offset += 90_000;   // the desktop ran a minute and a half
            const from = now();
            const counts = await accountData().erase([ada]);
            assert.strictEqual((await row(running.id)).state, 'ended', 'the running desktop ended in the erasure');
            const at = Number((await row(running.id)).ended_at);
            assert.ok(at >= from && at <= now(), 'at the erasure\'s own time');
            assert.strictEqual(counts.retained.run_sessions, 2, `both desktops are kept for their money: ${JSON.stringify(counts)}`);
            for (const s of [running, waiting]) {
                const r = await row(s.id);
                assert.deepStrictEqual([r.state, r.end_reason, Number(r.ended_at)], ['ended', 'ended', at], `${s.id}: it ended in the erasure`);
                assert.strictEqual(Number(r.erased_at), at, 'and is marked as kept by an erasure');
                assert.ok(await t.db.maybe('SELECT 1 AS one FROM run_events_outbox WHERE event_id = $1', [`run:${s.id}:run.session.ended`]), 'run.session.ended is written with it');
            }
            const kept = await row(running.id);
            assert.strictEqual(Number(kept.desk_cleanup_after), at, 'its desk goes to the cleanup lane at once');
            assert.deepStrictEqual([kept.task_origins, kept.task_id, kept.billing_state], [null, null, 'held'], 'what it said about the task is gone; its money is still to settle');
            assert.strictEqual(Number(await t.db.value('SELECT count(*) FROM run_session_actions WHERE session_id = $1', [running.id])), 0, 'its timeline left with the person');
            assert.ok(await t.db.maybe('SELECT 1 AS one FROM run_usage_outbox WHERE event_id = $1', [`run:${running.id}:1`]), 'its last half minute was metered at the end');
            const swept = await sweepErased(t.db, { now: now() });
            assert.strictEqual(swept.sessions, 0, 'the sweep leaves a row whose money and desk are not done');

            // The lanes: past the hold's renewal point and every retry, with a lease check due.
            const before = billing.calls.length;
            const leasesBefore = desks.asked.filter((a) => a[0] === 'lease').length;
            const metered = Number(await t.db.value("SELECT count(*) FROM run_usage_outbox WHERE event_id LIKE $1", [`run:${running.id}:%`]));
            t.clock.offset += 280_000;
            await sessions.tick();
            await sessions.deskCleanups();
            const after = billing.calls.slice(before);
            assert.deepStrictEqual(onHold(kept, 'extend').filter((c) => after.includes(c)), [], 'the hold is never extended for the deleted person');
            assert.strictEqual(desks.asked.filter((a) => a[0] === 'lease').length - leasesBefore, 0, 'no desk is leased for them');
            assert.ok(!desks.leases.has(`${OPENVIBE} ${kept.desk}`), 'the running desk was closed on its machine');
            assert.strictEqual(Number(await t.db.value("SELECT count(*) FROM run_usage_outbox WHERE event_id LIKE $1", [`run:${running.id}:%`])), metered, 'no minute is metered after the erasure');
            const paid = await holdOf(running.id);
            assert.strictEqual(paid.status, 'settled', 'Billing settled the minutes it ran');
            const [settled] = onHold(kept, 'settle');
            const ms = settled.body.usage.input_tokens;
            assert.ok(ms >= 89_000 && ms < 100_000, `the minute and a half it ran, and nothing after the erasure: ${ms} ms`);
            assert.strictEqual((await holdOf(waiting.id)).status, 'released', 'the waiting desktop\'s hold was given back whole');
            assert.strictEqual((await row(his.id)).state, 'running', "Bo's desktop still runs");
            assert.ok(onHold(his, 'extend').length > 0, 'and his hold is kept alive');

            // Settled and closed: the deleted accounts' sweep removes what was kept.
            const done2 = await sweepErased(t.db, { now: now() });
            assert.strictEqual(done2.sessions, 2, 'both rows go once their money and desk are done');
            assert.strictEqual(Number(await t.db.value('SELECT count(*) FROM run_sessions WHERE owner = $1', [`user:${ada}`])), 0, 'nothing of the person is left in run_sessions');
            assert.ok(await row(his.id), "Bo's session stays");
            await sessions.finish(await sessions.get(his.id), 'ended', 'done');
        });

        await check('a desktop row kept only for its money goes once Billing has settled it', async () => {
            const cy = ids.newId('user');
            const s = await open(cy);
            assert.deepStrictEqual([s.state, s.billing_state], ['running', 'held'], 'set-up: a desktop running on a hold');
            // Ended by its person; Billing's settle did not get through, so the money is still to settle at the erasure.
            await t.db.exec("UPDATE run_sessions SET state = 'ended', ended_at = $2, end_reason = 'ended', billing_retry_at = $3 WHERE id = $1", [s.id, now(), now() + 60_000]);
            await sessions.tick();
            await sessions.deskCleanups();
            const counts = await accountData().erase([cy]);
            assert.strictEqual(counts.retained.run_sessions, 1, JSON.stringify(counts));
            assert.strictEqual((await sweepErased(t.db, { now: now() })).sessions, 0, 'kept while its money is not settled');
            assert.ok(await row(s.id), 'the row Billing settles from is there');
            t.clock.offset += 61_000;
            await sessions.tick();
            await sessions.deskCleanups();
            assert.strictEqual((await row(s.id)).billing_state, 'settled', 'Billing settled it from the kept row');
            assert.strictEqual((await sweepErased(t.db, { now: now() })).sessions, 1, 'then the sweep removes it');
            assert.strictEqual(await row(s.id), null, 'no row of the person is kept after its money is settled');
        });

        await check("a desktop whose settle Billing left unresolved keeps its row and Billing's answer through the erasure and every sweep, naming no one", async () => {
            const cy = ids.newId('user');
            const s = await open(cy);
            assert.deepStrictEqual([s.state, s.billing_state], ['running', 'held'], 'set-up: a desktop running on a hold');
            // Billing closed the hold on its side: the settle is answered 409, kept unresolved with that answer.
            (await holdOf(s.id)).status = 'released';
            t.clock.offset += 30_000;
            await sessions.finish(await sessions.get(s.id), 'ended', 'done');
            await sessions.deskCleanups();
            const before = await row(s.id);
            assert.deepStrictEqual([before.state, before.billing_state, before.desk_cleanup_after], ['ended', 'unresolved', null], 'set-up: unresolved, its desk closed');
            assert.ok(before.billing_receipt, "set-up: Billing's answer is on the row");
            const counts = await accountData().erase([cy]);
            assert.strictEqual(counts.retained.run_sessions, 1, `kept for its money: ${JSON.stringify(counts)}`);
            const kept = await row(s.id);
            assert.ok(kept, 'the erasure keeps the money record');
            assert.deepStrictEqual([kept.billing_state, kept.billing_hold_id, kept.billing_hour_nano, kept.billing_hold_nano],
                [before.billing_state, before.billing_hold_id, before.billing_hour_nano, before.billing_hold_nano], 'with what was held and asked');
            assert.deepStrictEqual(kept.billing_receipt, before.billing_receipt, "and Billing's answer");
            assert.strictEqual(kept.owner, 'user:deleted', 'it leads to no one');
            assert.strictEqual((await sweepErased(t.db, { now: now() })).sessions, 0, 'the sweep keeps it');
            t.clock.offset += 24 * 3600_000;
            await sessions.tick();
            assert.strictEqual((await sweepErased(t.db, { now: now() })).sessions, 0, 'a day later too');
            assert.ok(await row(s.id), 'still there');
            assert.strictEqual(Number(await t.db.value('SELECT count(*) FROM run_sessions WHERE owner = $1', [`user:${cy}`])), 0, 'no row names the person');
        });

        await check('a desktop whose settle Billing has not taken yet is kept for its money without its owner, then settled and swept', async () => {
            const dee = ids.newId('user');
            const s = await open(dee);
            // Ended by its person; Billing's settle did not get through, so it waits its turn, the hold still to settle.
            await t.db.exec("UPDATE run_sessions SET state = 'ended', ended_at = $2, end_reason = 'ended', billing_retry_at = $3 WHERE id = $1", [s.id, now(), now() + 60_000]);
            await sessions.tick();
            await sessions.deskCleanups();
            const before = await row(s.id);
            assert.deepStrictEqual([before.state, before.billing_state, before.desk_cleanup_after], ['ended', 'held', null], 'set-up: its settle is still to do, its desk closed');
            await accountData().erase([dee]);
            assert.strictEqual((await row(s.id)).owner, 'user:deleted', 'the erasure leaves it no owner: settling goes by the hold alone');
            assert.strictEqual((await sweepErased(t.db, { now: now() })).sessions, 0, 'kept while Billing has not settled it');
            assert.strictEqual(Number(await t.db.value('SELECT count(*) FROM run_sessions WHERE owner = $1', [`user:${dee}`])), 0, 'no row names the person while it waits');
            t.clock.offset += 61_000;
            await sessions.tick();
            assert.strictEqual((await row(s.id)).billing_state, 'settled', 'Billing settled it from the ownerless row');
            assert.strictEqual((await holdOf(s.id)).status, 'settled');
            assert.strictEqual((await sweepErased(t.db, { now: now() })).sessions, 1, 'then the sweep removes it');
        });

        await check("a person's own deletion of a desktop Billing left unresolved keeps its money record, counted as retained, not held for ever", async () => {
            const eve = ids.newId('user');
            const s = await open(eve);
            (await holdOf(s.id)).status = 'released';
            await t.db.exec("UPDATE run_sessions SET task_origins = '[\"https://eve.example\"]'::jsonb, task_id = $2 WHERE id = $1", [s.id, ids.newId('task')]);
            await sessions.finish(await sessions.get(s.id), 'ended', 'done');
            await sessions.deskCleanups();
            assert.strictEqual((await row(s.id)).billing_state, 'unresolved', 'set-up: unresolved');
            const deletion = require('../server/sessions/deletion').createDeletion({ db: t.db, sessions, now, events, stream });
            const rec = await deletion.run(`user:${eve}`, { scope: 'session', session_id: s.id });
            const kept = await row(s.id);
            assert.ok(kept && kept.billing_receipt, "Billing's answer stays");
            assert.deepStrictEqual([kept.task_origins, kept.task_id], [null, null], 'what it said about the task is gone');
            assert.deepStrictEqual([rec.complete, rec.held, rec.retained.run_sessions_unresolved], [true, [], 1], JSON.stringify(rec));
        });

        await check("an erased account's queued job ends with run.job.cancelled, its agent step's end and its stream's end", async () => {
            const ada = ids.newId('user');
            const P = ids.newId('project');
            const job = await t.db.tx(async (tx) => {
                const m = await store.mint(tx, t.request({ args: { prompt: 'mine' } }), { projectId: P, requester: `user:${ada}`, idempotencyKey: `k-${ids.ulid()}`, now: now() });
                await events.queued(tx, m.row);
                return m.row;
            });
            stream.seed(job);
            const seen = [];
            const sub = stream.subscribe(job.id, { onEvent: (e) => seen.push(e) });
            assert.strictEqual(sub.ended, false, 'set-up: the stream is open and waiting');
            const counts = await accountData().erase([ada]);
            assert.strictEqual(counts.retained.run_jobs_cancelled, 1, JSON.stringify(counts));
            const ev = await t.db.maybe('SELECT envelope FROM run_events_outbox WHERE event_id = $1', [`run:${job.id}:cancelled`]);
            assert.ok(ev, 'run.job.cancelled is in the outbox');
            const env = typeof ev.envelope === 'string' ? JSON.parse(ev.envelope) : ev.envelope;
            assert.deepStrictEqual([env.event_type, env.payload.state, env.payload.requester.id], ['run.job.cancelled', 'cancelled', ada]);
            assert.ok(await t.db.maybe('SELECT 1 AS one FROM run_events_outbox WHERE event_id = $1', [`agent:${job.id}:cancelled`]), 'the agent step ends too');
            assert.deepStrictEqual(seen.map((e) => [e.type, e.state]).slice(-2), [['state', 'cancelled'], ['end', 'cancelled']], 'the waiting stream got its end');
            sub.unsubscribe();
        });

        await check('a job submitted for an erased person under a cached delegation is refused, not queued with their args', async () => {
            const P = ids.newId('project');
            const ada = ids.newId('user');
            const bo = ids.newId('user');
            t.network.members.set(`${P} ${ada}`, { role: 'admin' });
            t.network.members.set(`${P} ${bo}`, { role: 'admin' });
            const as2 = (subject) => ({ token: t.network.signService({ sub: 'svc:live', cap: ['run.job.submit', 'run.job.read'] }), headers: { 'X-OV-Subject': subject, 'X-OV-Project': P } });
            const first = await t.call('POST', '/api/v1/jobs', { ...as2(ada), body: t.request({ args: { prompt: 'first' } }), key: 'k-first' });
            assert.strictEqual(first.status, 201, first.text);
            const reads = t.network.memberState.reads;
            await accountData().erase([ada]);
            const late = await t.call('POST', '/api/v1/jobs', { ...as2(ada), body: t.request({ args: { prompt: 'after the erasure' } }), key: 'k-late' });
            assert.strictEqual(t.network.memberState.reads, reads, 'set-up: the delegation answer came from the cache');
            assert.deepStrictEqual([late.status, late.json && late.json.code], [403, 'project.not_delegated'], late.text);
            assert.strictEqual(Number(await t.db.value("SELECT count(*) FROM run_jobs WHERE job->'args'->>'prompt' = 'after the erasure'")), 0, 'no row holds what was sent');
            assert.strictEqual(Number(await t.db.value('SELECT count(*) FROM run_jobs WHERE requester = $1', [`user:${ada}`])), 0, 'no job names the person');
            const his = await t.call('POST', '/api/v1/jobs', { ...as2(bo), body: t.request(), key: 'k-bo' });
            assert.strictEqual(his.status, 201, `someone else still submits: ${his.text}`);
            // The mark is gone two hours later, with the cached answer and the person's last token long expired.
            assert.ok(await t.db.maybe('SELECT 1 AS one FROM run_erased_subjects WHERE subject = $1', [`user:${ada}`]));
            await sweepErased(t.db, { now: now() + erasedSubjects.KEEP_MS + 1 });
            assert.strictEqual(await t.db.maybe('SELECT 1 AS one FROM run_erased_subjects WHERE subject = $1', [`user:${ada}`]), null, 'a mark older than KEEP_MS is removed');
        });

        await check('no session opens for an erased person: not with their sign-in still valid, nor by a service naming them', async () => {
            const ada = ids.newId('user');
            const bo = ids.newId('user');
            // The access token Network signed for Ada a moment before her account was deleted.
            const hers = as(ada);
            await accountData().erase([ada]);
            const leasesBefore = desks.asked.filter((a) => a[0] === 'lease').length;
            const holdsBefore = billing.calls.filter((c) => c.path === '/internal/credits/holds').length;
            // That token is still within its lifetime.
            const own = await t.call('POST', `/api/v1/sessions?approved_hour_nano=${HOUR}`, { ...hers, body: { kind: 'desktop', ttl_s: 1800 } });
            assert.deepStrictEqual([own.status, own.json && own.json.code], [403, 'run.session.account_deleted'], own.text);
            const svc = await t.call('POST', '/api/v1/sessions', { token: t.network.signService({ sub: 'svc:actor', cap: ['run.session.create'] }), headers: { 'X-OV-Subject': ada }, body: { kind: 'browser' } });
            assert.deepStrictEqual([svc.status, svc.json && svc.json.code], [403, 'run.session.account_deleted'], svc.text);
            await sessions.tick();
            assert.strictEqual(Number(await t.db.value('SELECT count(*) FROM run_sessions WHERE owner = $1', [`user:${ada}`])), 0, 'no row names the person');
            assert.strictEqual(desks.asked.filter((a) => a[0] === 'lease').length, leasesBefore, 'no desk is leased for them');
            assert.strictEqual(billing.calls.filter((c) => c.path === '/internal/credits/holds').length, holdsBefore, 'nothing is held from their account');
            // Network's access token lives an hour and Run accepts one 30 s past its expiry (openvibe-sdk verifyUserToken
            // clockSkewSec): a token signed a moment before the erasure is still taken an hour and 30 s after it, so its
            // mark is still there when the sweep runs then.
            await sweepErased(t.db, { now: now() + 3600_000 + 30_000 + 1_000 });
            const late = await t.call('POST', '/api/v1/sessions', { ...hers, body: { kind: 'browser' } });
            assert.deepStrictEqual([late.status, late.json && late.json.code], [403, 'run.session.account_deleted'], `refused while their last token is still taken: ${late.text}`);
            const his = await t.call('POST', `/api/v1/sessions?approved_hour_nano=${HOUR}`, { ...as(bo), body: { kind: 'desktop', ttl_s: 1800 } });
            assert.strictEqual(his.status, 201, `someone else still opens one: ${his.text}`);
            await sessions.tick();
            await sessions.finish(await sessions.get(his.json.id), 'ended', 'done');
        });

        await check('no snapshot names an erased person: not one taken from a session row the erasure kept, nor one captured just before it took its lock', async () => {
            const fay = ids.newId('user');
            // A desktop still waiting on its quote: the erasure keeps its row, and the row keeps her id (its hold ask names her).
            billing.lose.add('create');
            const waiting = await open(fay);
            assert.deepStrictEqual([waiting.state, waiting.billing_state], ['placing', 'quoted'], 'set-up: a desktop waiting on its quote');
            const hers = as(fay);
            const control = { token: t.network.signService({ sub: 'svc:actor', cap: ['run.session.control'] }), headers: { 'X-OV-Subject': fay } };
            const snap = (who) => t.call('POST', `/api/v1/sessions/${waiting.id}/snapshot`, { ...who, body: {} });
            const snaps = async () => Number(await t.db.value('SELECT count(*)::int FROM run_session_snapshots WHERE owner = $1 OR session_id = $2', [`user:${fay}`, waiting.id]));
            const first = await snap(hers);
            assert.strictEqual(first.status, 201, `set-up: she captures her session: ${first.text}`);
            // A capture that took the erasure mark's lock before the erasure did commits after the table map's delete of
            // her snapshots: written here, in the erasure's own transaction, right after that delete.
            let injected = 0;
            const racing = new Proxy(t.db, {
                get(db, p) {
                    if (p !== 'tx') { const v = db[p]; return typeof v === 'function' ? v.bind(db) : v; }
                    return (fn, ...rest) => db.tx((tx) => fn(new Proxy(tx, {
                        get(x, q) {
                            if (q !== 'exec') { const v = x[q]; return typeof v === 'function' ? v.bind(x) : v; }
                            return async (sql, args) => {
                                const n = await x.exec(sql, args);
                                if (!injected && /DELETE FROM "?run_session_snapshots"?/.test(sql)) {
                                    injected = await x.exec(`INSERT INTO run_session_snapshots (id, session_id, owner, kind, template, width, height, ttl_s, idle_s, created_at)
                                        VALUES ($1, $2, $3, $4, 'browser', $5, $6, $7, $8, $9)`, [`snap_${ids.ulid()}`, waiting.id, `user:${fay}`, waiting.kind,
                                        Number(waiting.width), Number(waiting.height), Number(waiting.ttl_s), Number(waiting.idle_s), now()]);
                                }
                                return n;
                            };
                        },
                    })), ...rest);
                },
            });
            await create({ db: racing, log: quiet, events, stream, outbox, now }).erase([fay]);
            assert.strictEqual(injected, 1, 'set-up: a snapshot was written after the table map deleted hers');
            const kept = await row(waiting.id);
            assert.deepStrictEqual([kept.owner, kept.billing_state, kept.erased_at != null], [`user:${fay}`, 'quoted', true], 'set-up: the kept row still names her');
            assert.strictEqual(await snaps(), 0, 'the late snapshot left with her');
            for (const [who, name] of [[hers, 'her sign-in, still within its lifetime'], [control, 'a service holding control and naming her']]) {
                const late = await snap(who);
                assert.deepStrictEqual([late.status, late.json && late.json.code], [404, 'run.session.not_found'], `${name}: ${late.text}`);
            }
            // Two hours on, her mark is gone; the row is still kept for its quote, and a service naming her still reaches it.
            await sweepErased(t.db, { now: now() + erasedSubjects.KEEP_MS + 1 });
            assert.strictEqual(await t.db.maybe('SELECT 1 AS one FROM run_erased_subjects WHERE subject = $1', [`user:${fay}`]), null, 'set-up: her mark was swept');
            assert.ok(await row(waiting.id), 'set-up: the row is still kept');
            const after = await snap(control);
            assert.deepStrictEqual([after.status, after.json && after.json.code], [404, 'run.session.not_found'], after.text);
            assert.strictEqual(await snaps(), 0, 'no snapshot names her');
        });
    } finally {
        await sessions.stop();
        await t.close();
        await d.close();
        await new Promise((r) => billing.server.close(r));
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
