'use strict';
// Drive the real session routes and outbox. Only Bot is delayed; no sleeps or live machines.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

function gate() {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    return { arrived: entered.promise, release: resume.resolve, wait() { entered.resolve(); return resume.promise; } };
}

(async () => {
    const machine = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C';
    const leases = new Map(), requests = [], pauses = {};
    const desks = {
        enabled: true, status: () => ({ enabled: true }),
        async hosts() {
            await pauses.hosts?.wait();
            return [{ machine_id: machine, trust: 'first-party', shared: true, online: true, free: 2 }];
        },
        async lease(host, subject, body) {
            requests.push(body.session);
            await pauses.lease?.wait();
            leases.set(body.desk, body);
            return body;
        },
        async get(host, desk) { return leases.get(desk) || null; },
        async end(host, desk) { return leases.delete(desk) ? { ended: true, stopped: true } : null; },
        async act(host, desk, subject, command) {
            await pauses.act?.wait();
            return { result: 'ack', id: command.id };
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
