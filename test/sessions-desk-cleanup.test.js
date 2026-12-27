'use strict';
// A desk Bot does not confirm closed when its session stops is kept, retried a bounded number of times, and the
// session's status says so until it is closed. Only Bot is faked; the routes, outbox and cleanup lane are real.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { createDeskClient, DeskError } = require('../server/sessions/desks');

// A close takes more turns than the test's settle() gives, as a real Bot or PostgreSQL may: a check of the lane's result
// has to wait for the lane's own try (sessions.deskCleanups), not for a count of turns.
const turns = async (n) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

(async () => {
    const machine = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2D';
    const leases = new Map(), endCalls = [];
    let botDown = false, viaBot = false, hostOffline = false;
    // Bot's own desk-lease routes (OpenVibe.Bot server/api/desk-leases.js leaseFor) over the real desk client: a host
    // whose Link is not connected is no machine for the person (404 bot.device_not_found), and its lease stays.
    const bot = createDeskClient({
        config: { oauth: { clientId: 'run', clientSecret: 'fixture-only' }, network: { internalUrl: 'https://net.test' },
            dispatch: { botUrl: 'https://bot.test', botAudience: 'openvibe.bot', timeoutMs: 1000 } },
        fetchImpl: async (url, init = {}) => {
            if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'fixture-token', token_type: 'Bearer', expires_in: 3600 });
            const m = /\/api\/v1\/machines\/[^/]+\/desk-leases\/([^/?]+)$/.exec(url);
            if (!m) return Response.json({ code: 'not_found' }, { status: 404 });
            if (hostOffline) return Response.json({ code: 'bot.device_not_found', detail: 'no such machine for you' }, { status: 404 });
            const desk = decodeURIComponent(m[1]);
            const lease = leases.get(desk);
            if (!lease) return Response.json({ code: 'bot.lease_not_found', detail: 'no such desk lease for you' }, { status: 404 });
            if (init.method === 'DELETE') { leases.delete(desk); return Response.json({ machine_id: machine, desk, ended: true, stopped: true }); }
            return Response.json({ ...lease, machine_id: machine, shared: false });
        },
    });
    const desks = {
        enabled: true, fencesDispatch: true, status: () => ({ enabled: true }),
        async hosts() { return [{ machine_id: machine, trust: 'first-party', shared: true, online: true, free: 3 }]; },
        async lease(host, subject, body, options) {
            const send = async () => { leases.set(body.desk, body); return body; };
            return options?.dispatch ? (await options.dispatch(send)).response : send();
        },
        async get(host, desk) { return leases.get(desk) || null; },
        async end(host, desk, subject, options) {
            endCalls.push(desk);
            if (viaBot) return bot.end(host, desk, subject, options);
            if (botDown) throw new DeskError(503, 'run.session.bot_unavailable', 'Bot did not answer', { retryable: true });
            await turns(40);
            return leases.delete(desk) ? { ended: true, stopped: true } : null;
        },
        async act(host, desk, subject, command) { return { result: 'ack', id: command.id }; },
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
        assert.equal((await sessions.get(id)).state, 'running');
        const status = async () => {
            const got = await t.call('GET', '/api/v1/sessions/' + id, owner);
            assert.equal(got.status, 200, got.text);
            return got.json;
        };
        return { id, status, end: () => t.call('POST', '/api/v1/sessions/' + id + '/end', owner) };
    }
    const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
    // One pass of the cleanup lane, once its next check is due.
    async function pass(id) {
        const row = await sessions.get(id);
        if (row.desk_cleanup_after != null) t.clock.offset += Math.max(0, row.desk_cleanup_after - (Date.now() + t.clock.offset)) + 1;
        await sessions.tick();
        await sessions.deskCleanups();
        await settle();
    }

    await check('a desk Bot did not close on Stop stays visible as closing, and is closed by a later try', async () => {
        const { id, status, end } = await running();
        const desk = (await sessions.get(id)).desk;
        botDown = true;
        const stopped = await end();
        assert.equal(stopped.status, 200, stopped.text);
        assert.equal(stopped.json.state, 'ended');
        assert.match(stopped.json.end.detail, /still being closed/);
        assert.ok(leases.has(desk), 'Bot still holds the desk');
        const row = await sessions.get(id);
        assert.ok(row.desk_cleanup_after > row.ended_at, 'the failed close is kept for the cleanup lane');
        // The kept event says what ended, never the passing note.
        const ended = (await t.outboxRows('run.session.ended')).filter(e => e.payload.id === id);
        assert.equal(ended.length, 1);
        assert.doesNotMatch(String(ended[0].payload.end.detail), /closed/);

        await pass(id);   // Bot still down: the try fails and the status still says closing
        assert.match((await status()).end.detail, /still being closed/);
        assert.equal((await sessions.get(id)).desk_cleanup_attempts, 1);

        botDown = false;
        await pass(id);
        assert.ok(!leases.has(desk), 'the later try closed the desk');
        const after = await status();
        assert.equal(after.state, 'ended');
        assert.equal(after.end.reason, 'ended');
        assert.doesNotMatch(String(after.end.detail), /closed/);
        assert.equal((await sessions.get(id)).desk_cleanup_after, null);
    });

    await check('a desk that never closes is tried six times, then given up and still shown', async () => {
        const { id, status, end } = await running();
        const desk = (await sessions.get(id)).desk;
        botDown = true;
        assert.equal((await end()).status, 200);
        const first = endCalls.filter(d => d === desk).length;
        for (let i = 0; i < 10; i++) await pass(id);
        assert.equal(endCalls.filter(d => d === desk).length - first, 6, 'six cleanup tries, no more');
        const row = await sessions.get(id);
        assert.equal(row.desk_cleanup_after, null);
        assert.ok(row.desk_cleanup_failed_at > 0);
        assert.match((await status()).end.detail, /could not close its desk/);
        assert.ok(t.logs.some(l => l.includes(id) && l.includes('did not close after 6 tries')));
        botDown = false;
        leases.delete(desk);
    });

    await check('a desk whose host is offline at Stop is not taken for closed: it is kept and closed once the host is back', async () => {
        const { id, status, end } = await running();
        const desk = (await sessions.get(id)).desk;
        viaBot = true; hostOffline = true;
        try {
            const stopped = await end();
            assert.equal(stopped.status, 200, stopped.text);
            assert.equal(stopped.json.state, 'ended');
            assert.ok(leases.has(desk), 'Bot still holds the lease: nothing deleted it');
            assert.match(stopped.json.end.detail, /still being closed/, 'a machine Bot cannot reach did not confirm the close');
            assert.ok((await sessions.get(id)).desk_cleanup_after > 0, 'the desk is kept for the cleanup lane');

            hostOffline = false;
            await pass(id);
            assert.ok(!leases.has(desk), 'the lane closed the desk once its host was back');
            assert.doesNotMatch(String((await status()).end.detail), /closed/);
            assert.equal((await sessions.get(id)).desk_cleanup_after, null);
        } finally { viaBot = false; hostOffline = false; }
    });

    // Main's rule (#530): another session's lease on the desk means Bot no longer holds this session's desk.
    await check('a desk that holds another session\'s lease at Stop counts as closed: nothing is kept, no closing note', async () => {
        const { id, end } = await running();
        const desk = (await sessions.get(id)).desk;
        leases.get(desk).session = 'ses_another';
        viaBot = true;
        try {
            const stopped = await end();
            assert.equal(stopped.status, 200, stopped.text);
            assert.equal(stopped.json.state, 'ended');
            assert.doesNotMatch(String(stopped.json.end.detail), /closed/);
            assert.equal((await sessions.get(id)).desk_cleanup_after, null, 'no cleanup kept for a desk that is not this session\'s');
            assert.ok(leases.has(desk), 'the other session\'s lease is left alone');
        } finally { viaBot = false; leases.delete(desk); }
    });

    await check('the cleanup lane takes another session\'s lease for closed after one try, never gives up on it', async () => {
        const { id, status, end } = await running();
        const desk = (await sessions.get(id)).desk;
        botDown = true;
        assert.equal((await end()).status, 200);
        botDown = false;
        leases.get(desk).session = 'ses_another';
        viaBot = true;
        try {
            const first = endCalls.filter(d => d === desk).length;
            for (let i = 0; i < 3; i++) await pass(id);
            assert.equal(endCalls.filter(d => d === desk).length - first, 1, 'one try, then done');
            const row = await sessions.get(id);
            assert.equal(row.desk_cleanup_after, null);
            assert.equal(row.desk_cleanup_failed_at, null, 'not given up');
            assert.doesNotMatch(String((await status()).end.detail), /closed/);
            assert.ok(leases.has(desk), 'the other session\'s lease is left alone');
        } finally { viaBot = false; leases.delete(desk); }
    });

    await t.close();
    done();
})().catch(e => { console.error(e); process.exit(1); });
