'use strict';
// Exercise Run's normal HTTP routes with one synthetic owner, two saved profiles and no real desks.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const machine = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C';
    const desktops = new Map();
    const clicked = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const desks = {
        enabled: true,
        async hosts() { return [{ machine_id: machine, trust: 'first-party', shared: true, online: true, free: 2 }]; },
        async lease(_host, subject, body) {
            assert.ok(!desktops.has(body.desk), 'the new session gets a separate desk');
            desktops.set(body.desk, { subject, profile: { cookies: [], origins: [] } });
            return body;
        },
        async get(_host, desk) { return desktops.get(desk) || null; },
        async end(_host, desk) { return desktops.delete(desk) ? { ended: true } : null; },
        async act(_host, desk, subject, command) {
            const local = desktops.get(desk);
            assert.ok(local, 'Run must send to a leased desk');
            assert.equal(subject, local.subject);
            const { action } = command.value;
            const ack = (data) => ({ id: command.id, result: 'ack', data });
            if (action === 'profile_import') {
                local.profile = structuredClone(command.value.profile);
                return ack({ done: true });
            }
            if (action === 'profile_export') return ack(structuredClone(local.profile));

            const [{ origin, entries: [marker] }] = local.profile.origins;
            if (command.kind === 'input' && action === 'type') {
                marker[1] = command.value.text;
                return ack({ done: true });
            }
            if (command.kind === 'browser' && action === 'read') return ack({ url: origin, text: marker[1] });
            if (command.kind === 'browser' && action === 'click') {
                const text = marker[1] + ' opened';
                marker[1] = text;
                const response = ack({ url: origin, text, receipt: { url_changed: false, appeared: [text], gone: 1 } });
                clicked.resolve();
                await reply.promise; // The normal action is already delivered; only its response is delayed.
                return response;
            }
            assert.fail('unexpected fixture command: ' + command.kind + '/' + action);
        },
    };
    const t = await boot({ appOpts: { desks } });
    const subject = ids.newId('user');
    const owner = { token: t.network.signUser({ subject }) };
    const actor = {
        token: t.network.signService({ sub: 'svc:actor', cap: ['run.session.create', 'run.session.control'] }),
        headers: { 'X-OV-Subject': subject },
    };
    const alpha = { actorId: 'act_01JZ0000000000000000000001', task: 'tsk_01JZ0000000000000000000001', origin: 'https://alpha.example.test', text: 'Alpha page' };
    const beta = { actorId: 'act_01JZ0000000000000000000002', task: 'tsk_01JZ0000000000000000000002', origin: 'https://beta.example.test', text: 'Beta page' };
    async function request(method, path, { as = owner, body, status = 200 } = {}) {
        const r = await t.call(method, '/api/v1' + path, { ...as, body });
        assert.equal(r.status, status, method + ' ' + path + ': ' + r.text);
        return r.json;
    }
    const session = (s, path = '') => '/sessions/' + s.id + path;
    const lease = async (s) => (await request('GET', session(s, '/control'))).lease;
    const act = (s, path, body, as) => request('POST', session(s, path), { body, as });
    const read = (s, id) => act(s, '/commands', { id, kind: 'browser', value: { action: 'read' } });
    const type = (s, id, text) => act(s, '/person-commands', { id, kind: 'input', value: { action: 'type', text } }, actor);
    function receipt(r, s, id, data) {
        assert.deepEqual([r.session_id, r.id, r.result, r.state, r.delivery, r.retry.safe, r.data],
            [s.id, id, 'ack', 'running', 'delivered', false, data]);
    }
    async function open(profile) {
        const created = await request('POST', '/sessions?template=kept-browser&actor=' + profile.actorId,
            { as: actor, body: { kind: 'browser', task_id: profile.task }, status: 201 });
        await t.app.locals.sessions.tick();
        const current = await request('GET', session(created));
        assert.deepEqual([current.id, current.task_id, current.state, current.placement.machine],
            [created.id, profile.task, 'running', machine]);
        return current;
    }

    try {
        await check('two kept tasks retain their own receipts and lease when the owner takes one desk back', async () => {
            for (const profile of [alpha, beta]) {
                const first = await open(profile);
                // Seed only the fake browser's local storage; Run must save and restore it through its real lifecycle.
                desktops.get(first.placement.desk).profile.origins.push({ origin: profile.origin, entries: [['page', profile.text]] });
                assert.equal((await request('POST', session(first, '/end'))).state, 'ended');
                assert.deepEqual(await request('GET', '/actor-profiles/' + profile.actorId + '/sites'),
                    { sites: [new URL(profile.origin).hostname] });
            }
            const a = await open(alpha), b = await open(beta);
            assert.notEqual(a.placement.desk, b.placement.desk);
            receipt(await read(a, 'alpha-before'), a, 'alpha-before', { url: alpha.origin, text: alpha.text });
            receipt(await read(b, 'beta-before'), b, 'beta-before', { url: beta.origin, text: beta.text });
            const betaLease = await lease(b);
            const holder = { kind: 'ai', subject: 'svc:actor' };
            const granted = (await act(a, '/control/grant', { holder })).lease;
            assert.deepEqual(granted.holder, holder);

            const action = act(a, '/commands', { id: 'alpha-click', kind: 'browser', value: { action: 'click', selector: 'button' } }, actor);
            let taken, carried;
            try {
                await Promise.race([clicked.promise, action.then(() => assert.fail('click replied before the fixture received it'))]);
                taken = (await act(a, '/control/take')).lease;
                assert.deepEqual(taken.holder, { kind: 'person', subject });
                assert.equal(taken.seq, granted.seq + 1);
                t.clock.offset += 1000;
            } finally {
                reply.resolve();
                carried = await action;
            }
            receipt(carried, a, 'alpha-click', {
                url: alpha.origin, text: 'Alpha page opened',
                receipt: { url_changed: false, appeared: ['Alpha page opened'], gone: 1 },
            });
            assert.deepEqual(await lease(a), taken, 'a delayed receipt cannot renew the new lease');
            assert.deepEqual(await lease(b), betaLease, 'taking back A must not affect B');

            receipt(await type(a, 'alpha-type', 'Alpha owner edit'), a, 'alpha-type', { done: true });
            const alphaRenewed = await lease(a);
            assert.equal(alphaRenewed.seq, taken.seq);
            assert.ok(alphaRenewed.expires_ms > taken.expires_ms, 'current owner input still renews');
            receipt(await read(b, 'beta-after'), b, 'beta-after', { url: beta.origin, text: beta.text });
            receipt(await type(b, 'beta-type', 'Beta owner edit'), b, 'beta-type', { done: true });
            assert.deepEqual(await lease(a), alphaRenewed, 'input on B never renews the lease on A');
            receipt(await read(a, 'alpha-final'), a, 'alpha-final', { url: alpha.origin, text: 'Alpha owner edit' });
            receipt(await read(b, 'beta-final'), b, 'beta-final', { url: beta.origin, text: 'Beta owner edit' });
            const alphaActions = (await request('GET', session(a, '/timeline'))).actions;
            const betaActions = (await request('GET', session(b, '/timeline'))).actions;
            assert.deepEqual(alphaActions.find(x => x.command_id === 'alpha-click')?.actor, holder);
            assert.deepEqual(alphaActions.find(x => x.action === 'owner_take_back')?.actor, { kind: 'person', subject });
            assert.ok(betaActions.every(x => x.command_id.startsWith('beta-')), 'B history contains only its own commands');
            assert.deepEqual(betaActions.find(x => x.command_id === 'beta-type')?.actor, { kind: 'person', subject });

            // The owner hands desk A back to the AI: its next command lands on A, and B does not move.
            const aiRead = (id) => ({ id, kind: 'browser', value: { action: 'read' } });
            const refused = await request('POST', session(a, '/commands'), { as: actor, body: aiRead('alpha-ai-early'), status: 403 });
            assert.notEqual(refused.delivery, 'delivered', 'the AI cannot act on A while the owner holds it');
            const betaHeld = await lease(b);
            const released = (await act(a, '/control/grant', { holder })).lease;
            assert.deepEqual([released.holder, released.seq], [holder, alphaRenewed.seq + 1]);
            t.clock.offset += 1000;
            receipt(await act(a, '/commands', aiRead('alpha-ai-after'), actor), a, 'alpha-ai-after', { url: alpha.origin, text: 'Alpha owner edit' });
            const alphaAfter = await lease(a);
            assert.deepEqual([alphaAfter.holder, alphaAfter.seq], [holder, released.seq], 'the AI command keeps the lease it was given');
            await request('POST', session(a, '/person-commands'), { as: actor, body: { id: 'alpha-owner-late', kind: 'input', value: { action: 'type', text: 'late' } }, status: 403 });
            assert.deepEqual(await lease(b), betaHeld, 'handing A back must not touch the lease on B');
            assert.deepEqual((await request('GET', session(b, '/timeline'))).actions, betaActions, 'handing A back adds nothing to B history');
            const alphaFinal = (await request('GET', session(a, '/timeline'))).actions;
            const after = alphaFinal.filter(x => !alphaActions.some(y => y.id === x.id)).map(x => [x.command_id, x.action, x.actor, x.result]);
            assert.deepEqual(after.reverse(), [
                ['alpha-ai-early', 'read', holder, 'refused'],
                ['control:' + released.seq, 'owner_release', holder, 'ack'],
                ['alpha-ai-after', 'read', holder, 'ack'],
                ['alpha-owner-late', null, { kind: 'person', subject }, 'refused'],
            ], 'A history names who acted, in order, and what was refused');
            receipt(await read(b, 'beta-last'), b, 'beta-last', { url: beta.origin, text: 'Beta owner edit' });
        });
    } finally { await t.close(); }
})().then(done).catch(e => { console.error(e); process.exit(1); });
