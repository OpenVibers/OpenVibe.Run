'use strict';
// A desk Bot does not confirm closed when its session stops is kept, retried a bounded number of times, and the
// session's status says so until it is closed. Only Bot is faked; the routes, outbox and cleanup lane are real.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { DeskError } = require('../server/sessions/desks');

(async () => {
    const machine = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2D';
    const leases = new Map(), endCalls = [];
    let botDown = false;
    const desks = {
        enabled: true, fencesDispatch: true, status: () => ({ enabled: true }),
        async hosts() { return [{ machine_id: machine, trust: 'first-party', shared: true, online: true, free: 3 }]; },
        async lease(host, subject, body, options) {
            const send = async () => { leases.set(body.desk, body); return body; };
            return options?.dispatch ? (await options.dispatch(send)).response : send();
        },
        async get(host, desk) { return leases.get(desk) || null; },
        async end(host, desk) {
            endCalls.push(desk);
            if (botDown) throw new DeskError(503, 'run.session.bot_unavailable', 'Bot did not answer', { retryable: true });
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

    await t.close();
    done();
})().catch(e => { console.error(e); process.exit(1); });
