'use strict';
// Drive the real session routes and outbox. Only Bot is delayed; no sleeps or live machines.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { createDeskClient, DeskError } = require('../server/sessions/desks');

function gate() {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    return { arrived: entered.promise, release: resume.resolve, wait() { entered.resolve(); return resume.promise; } };
}

(async () => {
    const machine = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C';
    const leases = new Map(), requests = [], pauses = {};
    let commandTransport = null, lostReply = null, cleanupOffline = false, afterEnd = null;
    const endCalls = [];
    const through = async (options, send) => options?.dispatch ? (await options.dispatch(send)).response : send();
    const desks = {
        enabled: true, fencesDispatch: true, status: () => ({ enabled: true }),
        async hosts() {
            await pauses.hosts?.wait();
            return [{ machine_id: machine, trust: 'first-party', shared: true, online: true, free: 2 }];
        },
        async lease(host, subject, body, options) {
            return through(options, async () => {
                requests.push(body.session);
                await pauses.lease?.wait();
                if (lostReply === 'delayed') {
                    lostReply = body;
                    throw new DeskError(503, 'run.session.bot_unavailable', 'lost reply after POST', { retryable: true, uncertain: true });
                }
                leases.set(body.desk, body);
                if (lostReply === 'already_allocated') throw new DeskError(503, 'run.session.bot_unavailable', 'lost reply after allocation', { retryable: true, uncertain: true });
                return body;
            });
        },
        async get(host, desk) { return leases.get(desk) || null; },
        async end(host, desk) {
            endCalls.push(desk);
            if (cleanupOffline) throw new DeskError(503, 'run.session.bot_unavailable', 'cleanup offline', { retryable: true });
            const ended = leases.delete(desk);
            if (afterEnd) { const then = afterEnd; afterEnd = null; await then(desk); }   // Bot ended it; its reply is still on the way
            return ended ? { ended: true, stopped: true } : null;
        },
        async act(host, desk, subject, command, options) {
            if (commandTransport) return commandTransport.act(host, desk, subject, command, options);
            return through(options, async () => {
                if (command.value.action === 'active_origin') {
                    await pauses.origin?.wait();
                    return { result: 'ack', id: command.id, data: { origin: 'https://example.test' } };
                }
                await pauses.act?.wait();
                return { result: 'ack', id: command.id };
            });
        },
    };
    const t = await boot({ appOpts: { desks } });
    const sessions = t.app.locals.sessions;
    async function open() {
        const subject = ids.newId('user');
        const owner = { token: t.network.signUser({ subject }) };
        const actor = { token: t.network.signService({ sub: 'svc:actor', cap: ['run.session.control'] }), headers: { 'X-OV-Subject': subject } };
        const created = await t.call('POST', '/api/v1/sessions', { ...owner, body: { kind: 'browser' } });
        assert.equal(created.status, 201, created.text);
        const id = created.json.id;
        const post = (path, body, as = owner) => t.call('POST', '/api/v1/sessions/' + id + path, { ...as, body });
        const control = () => t.call('GET', '/api/v1/sessions/' + id + '/control', owner);
        return { id, post, control, actor };
    }

    for (const phase of ['hosts', 'lease']) {
        await check('stop during ' + phase + ' leaves neither a desk nor a start event', async () => {
            const block = pauses[phase] = gate();
            const { id, post } = await open();
            await block.arrived;
            const ended = await post('/end');
            block.release();
            delete pauses[phase];
            await sessions.tick();
            assert.equal(ended.json.state, 'ended');
            assert.equal((await sessions.get(id)).state, 'ended');
            assert.equal(requests.includes(id), phase === 'lease', 'do not request a desk after stop');
            assert.ok(![...leases.values()].some(l => l.session === id), 'give a late lease back');
            const events = (await t.outboxRows()).filter(e => e.payload.id === id);
            assert.deepEqual(events.map(e => e.event_type), ['run.session.ended']);
            assert.ok(!t.logs.some(line => line.includes(id) && line.includes('contract.invalid')));
        });
    }

    for (const phase of ['initial OAuth', 'OAuth refresh after 401']) {
        await check('takeover during ' + phase + ' blocks the old controller before any authenticated Bot send', async () => {
            const { post, control, actor } = await open();
            await sessions.tick();
            assert.equal((await post('/control/grant', { holder: { kind: 'ai', subject: 'svc:actor' } })).status, 200);
            const token = gate();
            const after401 = phase.includes('401');
            let mints = 0, sends = 0;
            commandTransport = createDeskClient({
                config: { oauth: { clientId: 'run', clientSecret: 'fixture-only' }, network: { internalUrl: 'https://net.test' },
                    dispatch: { botUrl: 'https://bot.test', botAudience: 'openvibe.bot', timeoutMs: 1000 } },
                fetchImpl: async (url) => {
                    if (url.endsWith('/oauth/token')) {
                        if (++mints === (after401 ? 2 : 1)) await token.wait();
                        return Response.json({ access_token: 'fixture-token', token_type: 'Bearer', expires_in: 3600 });
                    }
                    assert.match(url, /\/commands$/);
                    ++sends;
                    if (after401 && sends === 1) return Response.json({}, { status: 401 });
                    return Response.json({ result: 'ack' });
                },
            });
            const wait = post('/commands', { id: 'queued', kind: 'browser', value: { action: 'read' } }, actor);
            await token.arrived;
            let taken;
            try { taken = await post('/control/take'); }
            finally { token.release(); }
            const reply = await wait;
            commandTransport = null;
            assert.equal(taken.status, 200, taken.text);
            assert.equal(reply.status, 403, reply.text);
            assert.equal(reply.json.code, 'run.session.control_held');
            assert.equal(sends, after401 ? 1 : 0);
            assert.deepEqual((await control()).json.lease, taken.json.lease);
            await post('/end');
        });
    }

    await check('a stale controller write and expiry read cannot replace a newer handoff', async () => {
        const { id, post, control } = await open();
        await sessions.tick();
        const original = await sessions.get(id);
        const grant = await post('/control/grant', { holder: { kind: 'ai', subject: 'svc:actor' } });
        assert.equal(grant.status, 200, grant.text);
        await assert.rejects(sessions.takeControl(original), { status: 409, code: 'run.session.control_changed' });
        t.clock.offset += 1000;
        const taken = await post('/control/take');
        assert.equal(taken.status, 200, taken.text);
        // Original lease is now expired; the much newer person lease is still current.
        t.clock.offset += 59_500;
        assert.deepEqual(await sessions.controlLease(original), taken.json.lease);
        assert.deepEqual((await control()).json.lease, taken.json.lease);
        const events = (await t.outboxRows('run.session.control_lease_changed')).filter(e => e.payload.session_id === id);
        assert.deepEqual(events.map(e => e.payload.lease.seq).sort(), [2, 3]);
        await post('/end');
    });

    await check('a delayed blind-sign-in origin cannot pause a newer controller or leave a pending approval', async () => {
        const { id, post, actor, control } = await open();
        await sessions.tick();
        const grant = await post('/control/grant', { holder: { kind: 'ai', subject: 'svc:actor' } });
        assert.equal(grant.status, 200, grant.text);
        const origin = pauses.origin = gate();
        const asking = post('/fill-requests', { origin: 'https://example.test' }, actor);
        await origin.arrived;
        let taken;
        try { taken = await post('/control/take'); }
        finally { origin.release(); delete pauses.origin; }
        const reply = await asking;
        assert.equal(taken.status, 200, taken.text);
        assert.equal(reply.status, 403, reply.text);
        assert.deepEqual((await control()).json.lease, taken.json.lease);
        assert.equal(await t.db.maybe('SELECT id FROM run_session_fill_requests WHERE session_id = $1', [id]), null);
        await post('/end');
    });

    await check('an allocation whose reply is lost keeps its tuple and reconciles the original desk', async () => {
        lostReply = 'already_allocated';
        const { id, post } = await open();
        await sessions.tick();
        lostReply = null;
        const pending = await sessions.get(id);
        assert.equal(pending.state, 'starting');
        assert.equal(pending.machine, machine);
        assert.ok(leases.has(pending.desk));
        assert.equal(requests.filter(x => x === id).length, 1);
        t.clock.offset += 61_000;
        await sessions.tick();
        const running = await sessions.get(id);
        assert.equal(running.state, 'running');
        assert.equal(running.desk, pending.desk);
        assert.equal(requests.filter(x => x === id).length, 1);
        await post('/end');
    });

    await check('a lease check while Stop closes the desk keeps the Stop, not "its machine no longer holds the desk"', async () => {
        const { id, post } = await open();
        await sessions.tick();
        assert.equal((await sessions.get(id)).state, 'running');
        // The tick's lease check runs after Bot ended the desk and before Stop wrote the session's end: it finds no lease.
        let looked = 0;
        const get = desks.get;
        desks.get = async (host, desk) => { if (desk === (await sessions.get(id)).desk) looked++; return get(host, desk); };
        afterEnd = async () => { t.clock.offset += 31_000; await sessions.tick(); };
        let stopped;
        try { stopped = await post('/end'); }
        finally { desks.get = get; afterEnd = null; }
        assert.equal(stopped.status, 200, stopped.text);
        assert.equal(looked, 1, 'the lease check ran while the desk was being closed');
        const row = await sessions.get(id);
        assert.deepEqual([row.state, row.end_reason], ['ended', 'ended'], 'the Stop is how it ended, not a lost machine');
        const ended = (await t.outboxRows('run.session.ended')).filter(e => e.payload.id === id);
        assert.deepEqual(ended.map(e => e.payload.end.reason), ['ended'], 'one end, said once');
    });

    const until = async (condition) => {
        const stop = Date.now() + 2000;
        while (!await condition()) {
            if (Date.now() > stop) throw new Error('cleanup fixture did not settle');
            await new Promise(r => setTimeout(r, 10));
        }
    };
    await check('a stopped uncertain allocation is cleaned by its persisted tuple after an outage', async () => {
        lostReply = 'delayed';
        const { id, post } = await open();
        await sessions.tick();
        const late = lostReply;
        lostReply = null;
        assert.equal(late.session, id);
        cleanupOffline = true;
        assert.equal((await post('/end')).status, 200);
        const stopped = await sessions.get(id);
        assert.equal(stopped.state, 'ended');
        assert.equal(stopped.desk, late.desk);
        assert.ok(stopped.desk_cleanup_after >= stopped.ended_at + 60_000);
        leases.set(late.desk, late);   // Bot completes the allocation after Stop answered.
        t.clock.offset += 61_000;
        const afterStop = endCalls.length;
        await sessions.tick();
        await until(() => endCalls.length > afterStop);
        assert.ok(leases.has(late.desk));
        assert.ok((await sessions.get(id)).desk_cleanup_after > stopped.desk_cleanup_after);
        cleanupOffline = false;
        t.clock.offset += 61_000;
        await sessions.tick();
        await until(async () => !leases.has(late.desk) && (await sessions.get(id)).desk_cleanup_after == null);
        assert.equal((await sessions.get(id)).state, 'ended');
        assert.deepEqual((await t.outboxRows()).filter(e => e.payload.id === id).map(e => e.event_type), ['run.session.ended']);
    });

    await check('a late agent reply cannot undo the person taking back control', async () => {
        const { id, post, control, actor } = await open();
        await sessions.tick();
        const grant = await post('/control/grant', { holder: { kind: 'ai', subject: 'svc:actor' } });
        assert.equal(grant.status, 200, grant.text);
        const block = pauses.act = gate();
        const pending = post('/commands', { id: 'reading', kind: 'browser', value: { action: 'read' } }, actor);
        await block.arrived;
        const taken = await post('/control/take');
        t.clock.offset += 1000;
        block.release();
        delete pauses.act;
        const reply = await pending;
        assert.equal(reply.json.result, 'ack', reply.text);
        assert.equal(taken.json.lease.holder.kind, 'person');
        assert.deepEqual((await control()).json.lease, taken.json.lease);
        assert.ok((await sessions.get(id)).last_used_at > taken.json.lease.since_ms);
        const follow = await post('/commands', { id: 'current', kind: 'browser', value: { action: 'read' } });
        assert.equal(follow.json.result, 'ack', follow.text);
        const current = (await control()).json.lease;
        assert.equal(current.seq, taken.json.lease.seq);
        assert.ok(current.expires_ms > taken.json.lease.expires_ms, 'current commands still renew');
        await post('/end');
    });

    await check('a reply from the same person on an older lease cannot extend the new lease', async () => {
        const { post, control } = await open();
        await sessions.tick();
        const block = pauses.act = gate();
        const pending = post('/commands', { id: 'old', kind: 'browser', value: { action: 'read' } });
        await block.arrived;
        await post('/control/grant', { holder: { kind: 'ai', subject: 'svc:actor' } });
        const taken = await post('/control/take');
        t.clock.offset += 1000;
        block.release();
        delete pauses.act;
        assert.equal((await pending).json.result, 'ack');
        assert.equal(taken.json.lease.seq, 3);
        assert.deepEqual((await control()).json.lease, taken.json.lease);
        await post('/end');
    });

    await check('an acknowledgement cannot revive a quiet lease that expired in flight', async () => {
        const { post, control } = await open();
        await sessions.tick();
        const block = pauses.act = gate();
        const pending = post('/commands', { id: 'quiet', kind: 'browser', value: { action: 'read' } });
        await block.arrived;
        t.clock.offset += 61_000;
        block.release();
        delete pauses.act;
        assert.equal((await pending).json.result, 'ack');
        assert.equal((await control()).json.lease.holder.kind, 'nobody');
        await post('/end');
    });

    await check('stopped computer history stays readable after control expires without logging a transition', async () => {
        const { id, post, control } = await open();
        await sessions.tick();
        await post('/end');
        const stopped = await sessions.get(id);
        t.clock.offset += 61_000;
        const history = await control();
        assert.equal(history.status, 200, history.text);
        assert.equal(history.json.lease.holder.kind, 'nobody');
        assert.deepEqual(await sessions.get(id), stopped);
        assert.ok(!(await t.outboxRows('run.session.control_lease_changed')).some(e => e.payload.session_id === id));
    });

    await t.close();
    done();
})().catch(e => { console.error(e); process.exit(1); });
