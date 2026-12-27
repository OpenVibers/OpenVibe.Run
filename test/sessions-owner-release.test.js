'use strict';
// Plan card 21 (DESK-01): the session history names the owner's hand-back owner_release, not the generic granted.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check: checkOnce, done } = require('./helpers/app');

(async () => {
    const machine = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2D';
    const open = new Set();
    const desks = {
        enabled: true,
        async hosts() { return [{ machine_id: machine, trust: 'first-party', shared: true, online: true, free: 8 }]; },
        async lease(_host, _subject, body) { open.add(body.desk); return body; },
        async get(_host, desk) { return open.has(desk) ? {} : null; },
        async end(_host, desk) { return open.delete(desk) ? { ended: true } : null; },
        async act(_host, desk, _subject, command) { return open.has(desk) ? { id: command.id, result: 'ack', data: { done: true } } : null; },
    };
    const t = await boot({ appOpts: { desks } });
    const sessions = t.app.locals.sessions;
    const person = ids.newId('user');
    const owner = 'user:' + person;
    const ai = { kind: 'ai', subject: 'svc:actor' };
    const me = { kind: 'person', subject: person };
    const nobody = { kind: 'nobody', subject: null };
    const nobodyRow = { kind: 'nobody', subject: '' }; // the history keeps nobody's subject as ''
    // Each check ends its own desk: one person keeps at most 3 sessions open.
    const started = [];
    const start = async () => {
        const { row } = await sessions.create(owner, 'service:actor', { kind: 'browser' });
        started.push(row.id);
        await sessions.tick();
        const s = await sessions.get(row.id);
        assert.equal(s.state, 'running', JSON.stringify(s.end || s.state));
        return s;
    };
    const check = async (name, fn) => {
        await checkOnce(name, fn);
        for (const id of started.splice(0)) { const s = await sessions.get(id); if (s && s.state !== 'ended') await sessions.finish(s, 'ended'); }
    };
    const fresh = (s) => sessions.get(s.id);
    const history = async (s) => (await sessions.timeline(s)).actions.filter(a => a.kind === 'control').reverse().map(a => [a.action, a.actor]);
    const eventReasons = async (s) => (await t.db.many('SELECT event_id, envelope FROM run_events_outbox ORDER BY id'))
        .map(r => typeof r.envelope === 'string' ? JSON.parse(r.envelope) : r.envelope)
        .filter(e => e.event_type === 'run.session.control_lease_changed' && e.payload.session_id === s.id)
        .map(e => e.payload.reason);

    try {
        await check('the agent taking a new desk from its first minute stays granted', async () => {
            const s = await start();
            await sessions.grantControl(s, ai);
            assert.deepEqual(await history(s), [['granted', ai]]);
        });

        await check('the owner takes the desk back, then hands it back: owner_release, in the history and the event', async () => {
            const s = await start();
            await sessions.grantControl(s, ai);
            await sessions.takeControl(await fresh(s));
            const lease = await sessions.grantControl(await fresh(s), ai);
            assert.deepEqual(lease.holder, ai);
            assert.deepEqual(await history(s), [['granted', ai], ['owner_take_back', me], ['owner_release', ai]]);
            assert.deepEqual(await eventReasons(s), ['granted', 'owner_take_back', 'owner_release']);
        });

        await check('the owner letting go to nobody is a release; a grant away from the agent is not', async () => {
            const s = await start();
            await sessions.grantControl(s, ai);
            await sessions.grantControl(await fresh(s), nobody);
            await sessions.grantControl(await fresh(s), me);
            await sessions.grantControl(await fresh(s), nobody);
            assert.deepEqual(await history(s), [['granted', ai], ['granted', nobodyRow], ['granted', me], ['owner_release', nobodyRow]]);
        });

        await check('the first minute Run lends the owner is not theirs to release, even after their own input', async () => {
            const s = await start();
            const r = await sessions.act(s, { id: 'own-type', kind: 'input', value: { action: 'type', text: 'hi' } }, me);
            assert.equal(r.result, 'ack');
            await sessions.grantControl(await fresh(s), ai);
            assert.deepEqual(await history(s), [['granted', ai]]);
        });

        await check('a lease the owner asked for and then hands on is a release', async () => {
            const s = await start();
            await sessions.grantControl(s, nobody);
            await sessions.requestControl(await fresh(s), me);
            await sessions.grantControl(await fresh(s), ai);
            assert.deepEqual(await history(s), [['granted', nobodyRow], ['requested', me], ['owner_release', ai]]);
        });

        await check('an owner lease that ran out is not a release: it expired, and the next grant is granted', async () => {
            const s = await start();
            await sessions.grantControl(s, ai);
            await sessions.takeControl(await fresh(s));
            t.clock.offset += 61_000;
            await sessions.grantControl(await fresh(s), ai);
            t.clock.offset = 0;
            assert.deepEqual(await history(s), [['granted', ai], ['owner_take_back', me], ['expired', nobodyRow], ['granted', ai]]);
        });

        await check('the same hand-back sent twice at once and again later is recorded once', async () => {
            const s = await start();
            await sessions.grantControl(s, ai);
            await sessions.takeControl(await fresh(s));
            const held = await fresh(s);
            const both = await Promise.allSettled([sessions.grantControl(held, ai), sessions.grantControl(held, ai)]);
            assert.ok(both.some(x => x.status === 'fulfilled'), 'one hand-back lands');
            for (const x of both) if (x.status === 'rejected') assert.equal(x.reason.code, 'run.session.control_changed');
            await sessions.grantControl(await fresh(s), ai);
            assert.deepEqual(await history(s), [['granted', ai], ['owner_take_back', me], ['owner_release', ai]]);
        });

        await check('a hand-back after the session ended writes nothing', async () => {
            const s = await start();
            await sessions.grantControl(s, ai);
            await sessions.takeControl(await fresh(s));
            const held = await fresh(s);
            await sessions.finish(held, 'ended');
            await assert.rejects(() => sessions.grantControl(held, ai), e => e.code === 'run.session.not_running');
            assert.deepEqual(await history(s), [['granted', ai], ['owner_take_back', me]]);
        });
    } finally { await t.close(); }
})().then(done).catch(e => { console.error(e); process.exit(1); });
