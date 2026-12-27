'use strict';
// The probes of a running desk (the periodic lease check, the still, a command) end a session whose host went away,
// but only Bot's own bot.lease_not_found means its desk is gone. A host that is offline (404 bot.device_not_found)
// keeps its lease, so the session keeps its desk for the bounded cleanup lane until that desk's close is confirmed.
// Bot's desk-lease routes are faked under the real desk client; the routes, the tick and the cleanup lane are real.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { createDeskClient } = require('../server/sessions/desks');

// A close takes more turns than the test's settle() gives, as a real Bot or PostgreSQL may: a check of the lane's result
// has to wait for the lane's own try (sessions.deskCleanups), not for a count of turns.
const turns = async (n) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

(async () => {
    const machine = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2D';
    const leases = new Map(), calls = [];
    let hostOffline = false;
    // As OpenVibe.Bot server/api/desk-leases.js answers: machineFor (404 bot.device_not_found while the machine is not
    // usable, its leases kept) before leaseFor (404 bot.lease_not_found).
    const bot = createDeskClient({
        config: { oauth: { clientId: 'run', clientSecret: 'fixture-only' }, network: { internalUrl: 'https://net.test' },
            dispatch: { botUrl: 'https://bot.test', botAudience: 'openvibe.bot', timeoutMs: 1000 } },
        fetchImpl: async (url, init = {}) => {
            if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'fixture-token', token_type: 'Bearer', expires_in: 3600 });
            const m = /\/api\/v1\/machines\/[^/]+\/desk-leases\/([^/?]+)(\/commands)?$/.exec(url);
            if (!m) return Response.json({ code: 'not_found' }, { status: 404 });
            const desk = decodeURIComponent(m[1]);
            calls.push([init.method || 'GET', desk, m[2] ? 'commands' : 'lease']);
            if (hostOffline) return Response.json({ code: 'bot.device_not_found', detail: 'no such machine for you' }, { status: 404 });
            const lease = leases.get(desk);
            if (!lease) return Response.json({ code: 'bot.lease_not_found', detail: 'no such desk lease for you' }, { status: 404 });
            if (m[2]) return Response.json({ id: 'c', result: 'ack', data: { format: 'jpeg', content_b64: Buffer.from('frame').toString('base64'), width: 640, height: 360 } });
            if (init.method === 'DELETE') { await turns(40); leases.delete(desk); return Response.json({ machine_id: machine, desk, ended: true, stopped: true }); }
            return Response.json({ ...lease, machine_id: machine, shared: false });
        },
    });
    const desks = {
        enabled: true, fencesDispatch: true, status: () => ({ enabled: true }),
        async hosts() { return [{ machine_id: machine, trust: 'first-party', shared: true, online: true, free: 3 }]; },
        async lease(host, subject, body, options) {
            const send = async () => { leases.set(body.desk, body); return { ...body, machine_id: machine }; };
            return options?.dispatch ? (await options.dispatch(send)).response : send();
        },
        get: (...a) => bot.get(...a),
        end: (...a) => bot.end(...a),
        act: (...a) => bot.act(...a),
    };
    const t = await boot({ appOpts: { desks } });
    const sessions = t.app.locals.sessions;

    async function running() {
        const subject = ids.newId('user');
        const owner = { token: t.network.signUser({ subject }) };
        const created = await t.call('POST', '/api/v1/sessions', { ...owner, body: { kind: 'browser' } });
        assert.equal(created.status, 201, created.text);
        const id = created.json.id;
        await sessions.tick();
        const row = await sessions.get(id);
        assert.equal(row.state, 'running');
        const status = async () => {
            const got = await t.call('GET', '/api/v1/sessions/' + id, owner);
            assert.equal(got.status, 200, got.text);
            return got.json;
        };
        return { id, desk: row.desk, owner, status };
    }
    const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
    // The periodic lease check, once it is due.
    async function leaseCheck() { t.clock.offset += 31_000; await sessions.tick(); await settle(); }
    // One pass of the cleanup lane, once its next check is due.
    async function pass(id) {
        const row = await sessions.get(id);
        if (row.desk_cleanup_after != null) t.clock.offset += Math.max(0, row.desk_cleanup_after - (Date.now() + t.clock.offset)) + 1;
        await sessions.tick();
        await sessions.deskCleanups();
        await settle();
    }
    const deletes = (desk) => calls.filter(c => c[0] === 'DELETE' && c[1] === desk).length;

    await check('the lease check finds the host offline: the session ends host_lost and keeps its desk until it is closed', async () => {
        const { id, desk, status } = await running();
        hostOffline = true;
        try {
            await leaseCheck();
            const lost = await status();
            assert.deepEqual([lost.state, lost.end.reason], ['ended', 'host_lost'], 'its time stops as before');
            assert.ok(leases.has(desk), 'Bot still holds the lease');
            assert.ok((await sessions.get(id)).desk_cleanup_after > 0, 'the desk is kept for the cleanup lane');
            assert.match(lost.end.detail, /still being closed/, 'the status says the desk is not closed yet');
            assert.match(lost.end.detail, /can no longer be reached/);

            await pass(id);   // still offline: the try fails and the desk stays kept
            assert.ok(leases.has(desk));
            assert.equal((await sessions.get(id)).desk_cleanup_attempts, 1);
            assert.match((await status()).end.detail, /still being closed/);

            hostOffline = false;
            await pass(id);
            assert.ok(!leases.has(desk), 'the lane closed that desk once its host was back');
            assert.equal(deletes(desk), 1);
            const row = await sessions.get(id);
            assert.equal(row.desk_cleanup_after, null);
            assert.equal(row.desk_cleanup_failed_at, null);
            assert.doesNotMatch(String((await status()).end.detail), /closed/);
        } finally { hostOffline = false; }
    });

    await check('the lease check hears Bot say the lease is gone: host_lost with nothing left to close', async () => {
        const { id, desk, status } = await running();
        leases.delete(desk);
        await leaseCheck();
        const lost = await status();
        assert.deepEqual([lost.state, lost.end.reason], ['ended', 'host_lost']);
        assert.doesNotMatch(String(lost.end.detail), /closed/);
        assert.equal((await sessions.get(id)).desk_cleanup_after, null);
        await pass(id);
        assert.equal(deletes(desk), 0, 'no close is sent for a lease Bot says is gone');
    });

    await check('the still finds the host offline: the session ends and its desk is kept for cleanup', async () => {
        const { id, desk, owner } = await running();
        hostOffline = true;
        try {
            const still = await t.call('GET', '/api/v1/sessions/' + id + '/still', owner);
            assert.equal(still.status, 404, still.text);
            const row = await sessions.get(id);
            assert.deepEqual([row.state, row.end_reason], ['ended', 'host_lost']);
            assert.ok(row.desk_cleanup_after > 0, 'the desk is kept for the cleanup lane');
        } finally { hostOffline = false; }
        await pass(id);
        assert.ok(!leases.has(desk), 'and closed by it');
        assert.equal((await sessions.get(id)).desk_cleanup_after, null);
    });

    await check('a command finds the host offline: refused host_lost, and its desk is kept for cleanup', async () => {
        const { id, desk, owner } = await running();
        hostOffline = true;
        try {
            const sent = await t.call('POST', '/api/v1/sessions/' + id + '/commands', { ...owner, body: { kind: 'screen', value: {} } });
            assert.equal(sent.status, 200, sent.text);
            assert.deepEqual([sent.json.result, sent.json.code, sent.json.state], ['refused', 'run.session.host_lost', 'ended']);
            assert.ok((await sessions.get(id)).desk_cleanup_after > 0, 'the desk is kept for the cleanup lane');
        } finally { hostOffline = false; }
        await pass(id);
        assert.ok(!leases.has(desk), 'and closed by it');
    });

    await check('Stop and the lease check at once on an offline host: whichever ends it, the desk is kept and closed later', async () => {
        const { id, desk, owner } = await running();
        hostOffline = true;
        try {
            t.clock.offset += 31_000;
            const [stopped] = await Promise.all([t.call('POST', '/api/v1/sessions/' + id + '/end', owner), sessions.tick()]);
            await settle();
            assert.equal(stopped.status, 200, stopped.text);
            assert.equal(stopped.json.state, 'ended');
            assert.ok((await sessions.get(id)).desk_cleanup_after > 0, 'the desk is kept for the cleanup lane');
        } finally { hostOffline = false; }
        await pass(id);
        assert.ok(!leases.has(desk), 'and closed by it');
        assert.equal(deletes(desk), 1, 'closed once');
    });

    await t.close();
    done();
})().catch(e => { console.error(e); process.exit(1); });
