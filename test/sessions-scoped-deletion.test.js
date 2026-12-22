'use strict';
// Scoped deletion (plan new 53, server/sessions/deletion.js): off by default; when on, each scope takes away access
// first, erases only what the person chose, and answers a completion record.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

function fakeDesks() {
    const desktops = new Map();
    const exports = [];
    return {
        desktops, exports,
        enabled: true,
        async hosts() { return [{ machine_id: 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C', trust: 'first-party', shared: true, online: true, free: 9 }]; },
        async lease(_host, subject, body) { desktops.set(body.desk, { subject, profile: { cookies: [], origins: [] } }); return body; },
        async get(_host, desk) { return desktops.get(desk) || null; },
        async end(_host, desk) { return desktops.delete(desk) ? { ended: true } : null; },
        async act(_host, desk, _subject, command) {
            const local = desktops.get(desk);
            const { action } = command.value || {};
            if (action === 'profile_import') { local.profile = structuredClone(command.value.profile); return { id: command.id, result: 'ack', data: { done: true } }; }
            if (action === 'profile_export') { exports.push(desk); return { id: command.id, result: 'ack', data: structuredClone(local.profile) }; }
            return { id: command.id, result: 'ack', data: { done: true } };
        },
    };
}

(async () => {
    await check('off by default: there is no deletion route', async () => {
        const t = await boot({ appOpts: { desks: fakeDesks() } });
        try {
            const r = await t.call('POST', '/api/v1/deletions', { token: t.network.signUser({ subject: ids.newId('user') }), body: { scope: 'all' } });
            assert.equal(r.status, 404);
        } finally { await t.close(); }
    });

    const desks = fakeDesks();
    const t = await boot({ env: { RUN_SCOPED_DELETION: '1' }, appOpts: { desks } });
    const subject = ids.newId('user');
    const guestId = ids.newId('user');
    const owner = { token: t.network.signUser({ subject }) };
    const guest = { token: t.network.signUser({ subject: guestId }) };
    const actor = { token: t.network.signService({ sub: 'svc:actor', cap: ['run.session.create', 'run.session.read', 'run.session.control'] }), headers: { 'X-OV-Subject': subject } };
    const ACT = 'act_01JZ0000000000000000000001';
    const ALPHA = 'tsk_01JZ0000000000000000000001', BETA = 'tsk_01JZ0000000000000000000002';
    async function request(method, path, { as = owner, body, status = 200 } = {}) {
        const r = await t.call(method, '/api/v1' + path, { ...as, body });
        assert.equal(r.status, status, method + ' ' + path + ': ' + r.text);
        return r.json;
    }
    const remove = (body, opts = {}) => request('POST', '/deletions', { body, ...opts });
    async function open(body = {}, query = '', as = owner) {
        const s = await request('POST', '/sessions' + query, { as, body: { kind: 'browser', ...body }, status: 201 });
        await t.app.locals.sessions.tick();
        assert.equal((await request('GET', '/sessions/' + s.id)).state, 'running');
        return s;
    }
    const share = (s) => request('POST', '/sessions/' + s.id + '/control/grant', { body: { holder: { kind: 'person', subject: guestId } } });
    const count = async (table, id) => Number((await t.db.one(`SELECT count(*)::int AS n FROM ${table} WHERE ${table === 'run_sessions' ? 'id' : 'session_id'} = $1`, [id])).n);

    try {
        await check('view: one person loses their share before anything else; the session goes on', async () => {
            const s = await open();
            await share(s);
            await request('GET', '/sessions/' + s.id + '/control', { as: guest });
            const rec = await remove({ scope: 'view', session_id: s.id, subject: guestId });
            assert.deepEqual([rec.scope, rec.target, rec.revoked.shares, rec.revoked.control_taken_back, rec.complete], ['view', { session_id: s.id, subject: guestId }, 1, 1, true]);
            assert.match(rec.deletion_id, /^del_/);
            assert.ok(!Number.isNaN(Date.parse(rec.completed_at)));
            await request('GET', '/sessions/' + s.id + '/control', { as: guest, status: 404 });
            const back = await request('GET', '/sessions/' + s.id + '/control');
            assert.deepEqual(back.lease.holder, { kind: 'person', subject });
            assert.equal((await request('GET', '/sessions/' + s.id)).state, 'running');
            await request('POST', '/sessions/' + s.id + '/end');
        });

        await check('session: shares go, the desk stops, then its history and the session are erased', async () => {
            const s = await open();
            await share(s);
            const rec = await remove({ scope: 'session', session_id: s.id });
            assert.deepEqual(rec.revoked, { sessions_stopped: 1, shares: 1, control_taken_back: 0 });
            assert.equal(rec.erased.run_sessions, 1);
            assert.ok(rec.erased.run_session_actions >= 1, 'the timeline is erased');
            assert.ok(rec.complete);
            assert.equal(desks.desktops.size, 0, 'the desk was stopped');
            for (const table of ['run_sessions', 'run_session_actions', 'run_session_control_guests']) assert.equal(await count(table, s.id), 0, table);
            await request('GET', '/sessions/' + s.id, { status: 404 });
        });

        await check('someone else’s session is not found, and a wrong scope or field is refused', async () => {
            const s = await open();
            await remove({ scope: 'session', session_id: s.id }, { as: guest, status: 404 });
            assert.equal((await request('GET', '/sessions/' + s.id)).state, 'running');
            await remove({ scope: 'everything' }, { status: 422 });
            await remove({ scope: 'session', session_id: s.id, task_id: ALPHA }, { status: 422 });
            await remove({ scope: 'task' }, { status: 422 });
            await remove({ scope: 'session', session_id: s.id });
        });

        await check('task: every session of that task, and no other', async () => {
            const a = await open({ task_id: ALPHA });
            await request('POST', '/sessions/' + a.id + '/end');
            const b = await open({ task_id: ALPHA });
            const other = await open({ task_id: BETA });
            const rec = await remove({ scope: 'task', task_id: ALPHA });
            assert.deepEqual([rec.erased.run_sessions, rec.revoked.sessions_stopped], [2, 1]);
            for (const s of [a, b]) assert.equal(await count('run_sessions', s.id), 0);
            assert.equal((await request('GET', '/sessions/' + other.id)).state, 'running');
            await request('POST', '/sessions/' + other.id + '/end');
        });

        await check('a session whose desk is still being cleaned up is held, and the record says so', async () => {
            const s = await open();
            await request('POST', '/sessions/' + s.id + '/end');
            await t.db.exec('UPDATE run_sessions SET desk_cleanup_after = $2 WHERE id = $1', [s.id, Date.now() + 60_000]);
            const rec = await remove({ scope: 'session', session_id: s.id });
            assert.deepEqual([rec.complete, rec.held], [false, [{ session_id: s.id, reason: 'desk_cleanup' }]]);
            await t.db.exec('UPDATE run_sessions SET desk_cleanup_after = NULL WHERE id = $1', [s.id]);
            assert.equal((await remove({ scope: 'session', session_id: s.id })).complete, true);
        });

        await check('workspace: the agent’s open desk stops without saving, its saved sign-ins go, its past sessions stay', async () => {
            const first = await open({}, '?template=kept-browser&actor=' + ACT, actor);
            desks.desktops.get((await request('GET', '/sessions/' + first.id)).placement.desk).profile.origins.push({ origin: 'https://alpha.example.test', entries: [['k', 'v']] });
            await request('POST', '/sessions/' + first.id + '/end');
            assert.deepEqual(await request('GET', '/actor-profiles/' + ACT + '/sites'), { sites: ['alpha.example.test'] });
            const second = await open({}, '?template=kept-browser&actor=' + ACT, actor);
            const saves = desks.exports.length;
            const rec = await remove({ scope: 'workspace', actor_id: ACT });
            assert.equal(desks.exports.length, saves, 'nothing was saved back from the desk being stopped');
            assert.deepEqual([rec.revoked.sessions_stopped, rec.erased.run_actor_profiles], [1, 1]);
            assert.equal(Number((await t.db.one('SELECT count(*)::int AS n FROM run_actor_profiles')).n), 0);
            assert.equal((await request('GET', '/sessions/' + second.id)).state, 'ended');
            assert.equal(await count('run_sessions', first.id), 1, 'the workspace scope keeps the sessions');
        });

        await check('agent: every session it ran goes too', async () => {
            const rec = await remove({ scope: 'agent', actor_id: ACT });
            assert.equal(rec.erased.run_sessions, 2);
            assert.equal(Number((await t.db.one('SELECT count(*)::int AS n FROM run_sessions WHERE actor_id = $1', [ACT])).n), 0);
        });

        await check('all: only from the person’s own sign-in; every desk stops and nothing of theirs is left', async () => {
            await remove({ scope: 'all' }, { as: actor, status: 403 });
            const s = await open();
            const rec = await remove({ scope: 'all' });
            assert.equal(rec.revoked.sessions_stopped, 1);
            assert.ok(rec.erased.run_sessions >= 1);
            assert.ok(rec.complete);
            assert.equal(desks.desktops.size, 0);
            assert.equal(await count('run_sessions', s.id), 0);
            assert.equal(Number((await t.db.one('SELECT count(*)::int AS n FROM run_sessions WHERE owner = $1', ['user:' + subject])).n), 0);
        });
    } finally { await t.close(); }
    done();
})();
