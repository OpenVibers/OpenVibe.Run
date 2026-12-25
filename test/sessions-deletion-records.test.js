'use strict';
// Scoped deletion's kept records (plan new 53, server/sessions/deletion.js): each deletion leaves a record without the
// ids it named, and the person lists their recent ones, so a deletion that finished after the page closed shows done.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

function fakeDesks() {
    const desktops = new Map();
    const out = {
        desktops, gate: null, entered: null,
        enabled: true,
        async hosts() { return [{ machine_id: 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C', trust: 'first-party', shared: true, online: true, free: 9 }]; },
        async lease(_host, subject, body) { desktops.set(body.desk, { subject }); return body; },
        async get(_host, desk) { return desktops.get(desk) || null; },
        async end(_host, desk) {
            if (out.gate) { if (out.entered) out.entered(); await out.gate; }
            return desktops.delete(desk) ? { ended: true } : null;
        },
        async act(_host, _desk, _subject, command) { return { id: command.id, result: 'ack', data: { done: true } }; },
    };
    return out;
}

(async () => {
    await check('off by default: there is no list of deletions', async () => {
        const t = await boot({ appOpts: { desks: fakeDesks() } });
        try {
            const r = await t.call('GET', '/api/v1/deletions', { token: t.network.signUser({ subject: ids.newId('user') }) });
            assert.equal(r.status, 404);
        } finally { await t.close(); }
    });

    const desks = fakeDesks();
    const t = await boot({ env: { RUN_SCOPED_DELETION: '1' }, appOpts: { desks } });
    const subject = ids.newId('user');
    const guestId = ids.newId('user');
    const owner = { token: t.network.signUser({ subject }) };
    const guest = { token: t.network.signUser({ subject: guestId }) };
    const service = { token: t.network.signService({ sub: 'svc:actor', cap: ['run.session.read'] }), headers: { 'X-OV-Subject': subject } };
    async function request(method, path, { as = owner, body, status = 200 } = {}) {
        const r = await t.call(method, '/api/v1' + path, { ...as, body });
        assert.equal(r.status, status, method + ' ' + path + ': ' + r.text);
        return r.json;
    }
    const remove = (body, opts = {}) => request('POST', '/deletions', { body, ...opts });
    const list = async (as = owner) => (await request('GET', '/deletions', { as })).deletions;
    const rows = async () => t.db.many('SELECT * FROM run_deletions WHERE owner = $1', ['user:' + subject]);
    async function open() {
        const s = await request('POST', '/sessions', { body: { kind: 'browser' }, status: 201 });
        await t.app.locals.sessions.tick();
        return s;
    }

    try {
        await check('the page closes while the desk is stopping: the deletion runs on, and the list shows it done', async () => {
            const s = await open();
            let release; desks.gate = new Promise((r) => { release = r; });
            const stopping = new Promise((r) => { desks.entered = r; });
            const page = new AbortController();
            const sent = fetch(t.base + '/api/v1/deletions', {
                method: 'POST', signal: page.signal,
                headers: { Authorization: 'Bearer ' + owner.token, 'Content-Type': 'application/json' },
                body: JSON.stringify({ scope: 'session', session_id: s.id }),
            }).catch((e) => e);
            // The answer must not come before Bot is asked to stop the desk (it would be a 404 without the route).
            await Promise.race([stopping, sent.then((r) => { throw new Error('answered before the desk stopped: ' + (r.status || r.message)); })]);
            page.abort();
            assert.equal((await sent).name, 'AbortError');
            const during = await list();
            assert.deepEqual([during.length, during[0].scope, during[0].state, during[0].complete, during[0].completed_at], [1, 'session', 'running', false, null]);
            desks.gate = null; desks.entered = null; release();
            let after;
            for (let i = 0; i < 50 && (!after || after.state === 'running'); i++) { await new Promise((r) => setTimeout(r, 20)); [after] = await list(); }
            assert.deepEqual([after.deletion_id, after.state, after.complete, after.held], [during[0].deletion_id, 'done', true, 0]);
            assert.deepEqual([after.revoked.sessions_stopped, after.erased.run_sessions], [1, 1]);
            assert.ok(!Number.isNaN(Date.parse(after.completed_at)));
            assert.equal(await t.db.maybe('SELECT id FROM run_sessions WHERE id = $1', [s.id]), null);
        });

        await check('a kept record names no session, task, agent or other person', async () => {
            const s = await open();
            await request('POST', '/sessions/' + s.id + '/control/grant', { body: { holder: { kind: 'person', subject: guestId } } });
            const answer = await remove({ scope: 'view', session_id: s.id, subject: guestId });
            assert.deepEqual(answer.target, { session_id: s.id, subject: guestId }, 'the answer still says what it did');
            const kept = JSON.stringify(await rows());
            for (const id of [s.id, guestId]) assert.ok(!kept.includes(id), 'the stored record holds ' + id);
            assert.ok(!JSON.stringify(await list()).includes(s.id));
            await request('POST', '/sessions/' + s.id + '/end');
        });

        await check('only the person (or a service acting for them) sees their records; a refused request leaves none', async () => {
            const before = (await list()).length;
            assert.equal((await list(service)).length, before);
            assert.deepEqual(await list(guest), []);
            const s = await open();
            await remove({ scope: 'session', session_id: s.id }, { as: guest, status: 404 });
            await remove({ scope: 'nothing' }, { status: 422 });
            assert.deepEqual(await list(guest), []);
            assert.equal((await list()).length, before);
            await request('POST', '/sessions/' + s.id + '/end');
        });

        await check('a deletion that breaks part way is listed as failed, never as done', async () => {
            const sessions = t.app.locals.sessions;
            const drop = sessions.dropProfile;
            sessions.dropProfile = async () => { throw new Error('database went away'); };
            try { await remove({ scope: 'workspace', actor_id: 'act_01JZ0000000000000000000001' }, { status: 500 }); } finally { sessions.dropProfile = drop; }
            const [last] = await list();
            assert.deepEqual([last.scope, last.state, last.complete], ['workspace', 'failed', false]);
        });

        await check('one still running when Run restarted shows as interrupted, and old records are pruned', async () => {
            const [last] = await list();
            await t.db.exec("UPDATE run_deletions SET state = 'running', completed_at = NULL WHERE id = $1", [last.deletion_id]);
            t.clock.offset = 20 * 60 * 1000;
            assert.equal((await list())[0].state, 'interrupted');
            t.clock.offset = 31 * 24 * 3600 * 1000;
            assert.deepEqual(await list(), [], 'nothing older than 30 days is listed');
            await remove({ scope: 'task', task_id: 'tsk_01JZ0000000000000000000009' });
            assert.equal((await rows()).length, 1, 'older rows were pruned');
            t.clock.offset = 0;
        });

        await check('all keeps only its own record; account deletion erases every record', async () => {
            t.clock.offset = 31 * 24 * 3600 * 1000 + 1000;
            await remove({ scope: 'task', task_id: 'tsk_01JZ0000000000000000000008' });
            const rec = await remove({ scope: 'all' });
            assert.deepEqual((await list()).map((d) => [d.deletion_id, d.state, d.complete]), [[rec.deletion_id, 'done', true]]);
            await require('../server/account-data').create({ db: t.db }).erase([subject]);
            assert.deepEqual(await rows(), []);
        });

        await check('the account is erased while a deletion waits on Bot: its record does not come back', async () => {
            const s = await open();
            let release; desks.gate = new Promise((r) => { release = r; });
            const stopping = new Promise((r) => { desks.entered = r; });
            const sent = remove({ scope: 'session', session_id: s.id });
            await Promise.race([stopping, sent.then((r) => { throw new Error('answered before the desk stopped: ' + JSON.stringify(r)); })]);
            await require('../server/account-data').create({ db: t.db }).erase([subject]);
            desks.gate = null; desks.entered = null; release();
            assert.equal((await sent).complete, true);
            assert.deepEqual(await rows(), []);
        });

        await check('all also erases a record Run left running when it restarted', async () => {
            const cut = await remove({ scope: 'task', task_id: 'tsk_01JZ0000000000000000000006' });
            await t.db.exec("UPDATE run_deletions SET state = 'running', completed_at = NULL WHERE id = $1", [cut.deletion_id]);
            t.clock.offset += 20 * 60 * 1000;
            assert.deepEqual((await list()).map((d) => [d.deletion_id, d.state]), [[cut.deletion_id, 'interrupted']]);
            const rec = await remove({ scope: 'all' });
            assert.deepEqual((await list()).map((d) => [d.deletion_id, d.state]), [[rec.deletion_id, 'done']]);
            assert.deepEqual((await rows()).map((r) => r.id), [rec.deletion_id]);
        });

        await check('a desktop whose money Billing has not settled is held: the record says done, not complete, without its ids', async () => {
            const s = await open();
            await request('POST', '/sessions/' + s.id + '/end');
            const hold = 'hld_01JZ0000000000000000000002';
            await t.db.exec("UPDATE run_sessions SET billing_state = 'held', billing_hold_id = $2, billing_retry_at = 0 WHERE id = $1", [s.id, hold]);
            const answer = await remove({ scope: 'session', session_id: s.id });
            assert.deepEqual([answer.complete, answer.held], [false, [{ session_id: s.id, reason: 'billing' }]]);
            const [last] = await list();
            assert.deepEqual([last.deletion_id, last.state, last.complete, last.held], [answer.deletion_id, 'done', false, 1]);
            const kept = JSON.stringify(await rows());
            for (const id of [s.id, hold]) assert.ok(!kept.includes(id), 'the stored record holds ' + id);
            await t.db.exec("UPDATE run_sessions SET billing_state = 'settled' WHERE id = $1", [s.id]);
            const again = await remove({ scope: 'session', session_id: s.id });
            assert.deepEqual([(await list())[0].deletion_id, (await list())[0].complete, (await list())[0].held], [again.deletion_id, true, 0]);
        });

        await check('a deletion that finished answers its record even when the record cannot be closed', async () => {
            const exec = t.db.exec;
            const broken = (pattern) => async (sql, params) => {
                if (pattern.test(sql)) throw Object.assign(new Error('connection reset'), { code: '08006' });
                return exec.call(t.db, sql, params);
            };
            const s = await open();
            t.db.exec = broken(/^UPDATE run_deletions SET state = 'done'/);
            let answer;
            try { answer = await remove({ scope: 'session', session_id: s.id }); } finally { t.db.exec = exec; }
            assert.deepEqual([answer.complete, answer.revoked.sessions_stopped, answer.erased.run_sessions], [true, 1, 1]);
            assert.equal(await t.db.maybe('SELECT id FROM run_sessions WHERE id = $1', [s.id]), null);
            assert.ok(t.logs.some((l) => l.includes(answer.deletion_id) && l.includes('08006')), 'the unclosed record is logged');
            // `all` whose older records could not be erased has not finished: its record says failed, never done.
            t.db.exec = broken(/^DELETE FROM run_deletions WHERE owner = /);
            try { await remove({ scope: 'all' }, { status: 500 }); } finally { t.db.exec = exec; }
            assert.equal((await list())[0].scope, 'all');
            assert.deepEqual([(await list())[0].state, (await list())[0].complete], ['failed', false]);
        });
    } finally { await t.close(); }
    done();
})();
