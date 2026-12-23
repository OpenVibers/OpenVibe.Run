'use strict';
// RUN_SESSION_GRANT_OWNER_ONLY: handing a desk's control over is the person's own act. An AI acting through a service
// token must not grant itself a desk its person took back; with the switch off (the default) nothing changes.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { loadConfig } = require('../server/config');
const { boot, check, done } = require('./helpers/app');

const machine = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C';
function fakeDesks() {
    const leased = new Map();
    return {
        enabled: true,
        async hosts() { return [{ machine_id: machine, trust: 'first-party', shared: true, online: true, free: 2 }]; },
        async lease(_host, _subject, body) { leased.set(body.desk, body); return body; },
        async get(_host, desk) { return leased.get(desk) || null; },
        async end(_host, desk) { return leased.delete(desk) ? { ended: true } : null; },
        async act(_host, _desk, _subject, command) { return { id: command.id, result: 'ack', data: { done: true } }; },
    };
}

async function withApp(env, fn) {
    const t = await boot({ appOpts: { desks: fakeDesks() }, env });
    try {
        const subject = ids.newId('user');
        const owner = { token: t.network.signUser({ subject }) };
        const actor = { token: t.network.signService({ sub: 'svc:actor', cap: ['run.session.control'] }), headers: { 'X-OV-Subject': subject } };
        const created = await t.call('POST', '/api/v1/sessions', { ...owner, body: { kind: 'browser' } });
        assert.equal(created.status, 201, created.text);
        await t.app.locals.sessions.tick();
        const path = '/api/v1/sessions/' + created.json.id;
        const call = (method, p, as, body) => t.call(method, path + p, { ...as, body });
        await fn({ subject, owner, actor, call, t });
    } finally { await t.close(); }
}

(async () => {
    const ai = { kind: 'ai', subject: 'svc:actor' };
    const read = (id) => ({ id, kind: 'browser', value: { action: 'read' } });

    await check('the switch is off by default', async () => {
        assert.equal(loadConfig({}).sessions.grantOwnerOnly, false);
        assert.equal(loadConfig({ RUN_SESSION_GRANT_OWNER_ONLY: '1' }).sessions.grantOwnerOnly, true);
    });

    await check('switched on, the AI cannot grant itself a desk its owner took back', async () => {
        await withApp({ RUN_SESSION_GRANT_OWNER_ONLY: '1' }, async ({ subject, owner, actor, call }) => {
            const given = await call('POST', '/control/grant', owner, { holder: ai });
            assert.equal(given.status, 200, given.text);
            assert.deepEqual(given.json.lease.holder, ai, 'the owner can still hand the desk to the AI');
            const taken = await call('POST', '/control/take', owner);
            assert.equal(taken.status, 200, taken.text);
            assert.deepEqual(taken.json.lease.holder, { kind: 'person', subject });
            const before = (await call('GET', '/timeline', owner)).json.actions;

            for (const holder of [ai, { kind: 'nobody' }, { kind: 'person', subject }]) {
                const refused = await call('POST', '/control/grant', actor, { holder });
                assert.equal(refused.status, 403, refused.text);
                assert.equal(refused.json.code, 'run.session.owner_only');
            }
            assert.deepEqual((await call('GET', '/control', owner)).json.lease, taken.json.lease, 'the lease did not move');
            assert.deepEqual((await call('GET', '/timeline', owner)).json.actions, before, 'a refused grant leaves no control change');

            const blocked = await call('POST', '/commands', actor, read('ai-blocked'));
            assert.equal(blocked.status, 403, blocked.text);
            assert.equal(blocked.json.code, 'run.session.control_held', 'the owner still holds the desk');

            const back = await call('POST', '/control/grant', owner, { holder: ai });
            assert.equal(back.status, 200, back.text);
            assert.deepEqual([back.json.lease.holder, back.json.lease.seq], [ai, taken.json.lease.seq + 1]);
            const acted = await call('POST', '/commands', actor, read('ai-after'));
            assert.equal(acted.status, 200, acted.text);
            assert.equal(acted.json.result, 'ack', 'once the owner gives it back, the AI acts');
        });
    });

    await check('switched on, the AI cannot take the desk by asking once its owner\'s hold lapses or is set to nobody', async () => {
        await withApp({ RUN_SESSION_GRANT_OWNER_ONLY: '1' }, async ({ subject, owner, actor, call, t }) => {
            const taken = await call('POST', '/control/take', owner);
            assert.deepEqual(taken.json.lease.holder, { kind: 'person', subject });
            t.clock.offset += 61_000;                     // the owner's 60 s hold lapses with no input
            const asked = await call('POST', '/control/request', actor);
            assert.equal(asked.status, 200, asked.text);
            assert.deepEqual(asked.json.lease.holder, { kind: 'nobody', subject: null }, 'the request is only recorded');
            const blocked = await call('POST', '/commands', actor, read('ai-after-lapse'));
            assert.equal(blocked.status, 403, blocked.text);
            assert.equal(blocked.json.code, 'run.session.control_held');
            const requested = await t.outboxRows('run.session.control_requested');
            assert.deepEqual(requested.at(-1).payload.requester, ai, 'the owner is told the AI asked');

            const nobody = await call('POST', '/control/grant', owner, { holder: { kind: 'nobody' } });
            assert.equal(nobody.status, 200, nobody.text);
            const again = await call('POST', '/control/request', actor);
            assert.equal(again.status, 200, again.text);
            assert.deepEqual(again.json.lease, nobody.json.lease, 'a desk the owner set to nobody stays unheld');

            const own = await call('POST', '/control/request', owner);
            assert.deepEqual(own.json.lease.holder, { kind: 'person', subject }, 'the person\'s own request still takes it');
        });
    });

    await check('switched off, an AI still takes an unheld desk by asking (unchanged)', async () => {
        await withApp({}, async ({ subject, owner, actor, call, t }) => {
            const taken = await call('POST', '/control/take', owner);
            assert.deepEqual(taken.json.lease.holder, { kind: 'person', subject });
            t.clock.offset += 61_000;
            const asked = await call('POST', '/control/request', actor);
            assert.equal(asked.status, 200, asked.text);
            assert.deepEqual(asked.json.lease.holder, ai);
        });
    });

    await check('switched off, a service acting for the person still grants (Actor today)', async () => {
        await withApp({}, async ({ subject, owner, actor, call }) => {
            const taken = await call('POST', '/control/take', owner);
            assert.deepEqual(taken.json.lease.holder, { kind: 'person', subject });
            const granted = await call('POST', '/control/grant', actor, { holder: ai });
            assert.equal(granted.status, 200, granted.text);
            assert.deepEqual(granted.json.lease.holder, ai);
        });
    });
})().then(done).catch((e) => { console.error(e); process.exit(1); });
