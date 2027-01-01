'use strict';
// Scoped deletion (plan new 53, server/sessions/deletion.js): off by default; when on, each scope takes away access
// first, erases only what the person chose, and answers a completion record.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

function fakeDesks() {
    const desktops = new Map();
    const exports = [];
    const out = {
        desktops, exports, failEnd: 0, gate: null, entered: null, actGate: null, actEntered: null,
        enabled: true,
        async hosts() { return [{ machine_id: 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C', trust: 'first-party', shared: true, online: true, free: 9 }]; },
        async lease(_host, subject, body) { desktops.set(body.desk, { subject, profile: { cookies: [], origins: [] } }); return body; },
        async get(_host, desk) { return desktops.get(desk) || null; },
        async end(_host, desk) {
            // failEnd: Bot answers the next ends with a 503, and the desk keeps running.
            // gate: the end waits until the test opens it (Bot slow to answer); entered() fires as it starts waiting.
            if (out.gate) { if (out.entered) out.entered(); await out.gate; }
            if (out.failEnd > 0) { out.failEnd--; throw Object.assign(new Error('Bot answered HTTP 503'), { status: 503, code: 'run.session.bot_refused' }); }
            return desktops.delete(desk) ? { ended: true } : null;
        },
        async act(_host, desk, _subject, command) {
            // actGate: the next command whose id starts with `slow` waits until the test opens it (its reply comes late);
            // actEntered() fires once it was sent.
            if (out.actGate && String(command.id).startsWith('slow')) { const g = out.actGate; out.actGate = null; if (out.actEntered) out.actEntered(); await g; }
            const local = desktops.get(desk);
            const { action } = command.value || {};
            if (action === 'profile_import') { local.profile = structuredClone(command.value.profile); return { id: command.id, result: 'ack', data: { done: true } }; }
            if (action === 'profile_export') { exports.push(desk); return { id: command.id, result: 'ack', data: structuredClone(local.profile) }; }
            return { id: command.id, result: 'ack', data: { done: true } };
        },
    };
    return out;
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

        await check('session and task: the session’s snapshots are erased with it, another session’s stay', async () => {
            const s = await open({ task_id: BETA });
            const other = await open();
            await request('POST', '/sessions/' + s.id + '/snapshot', { status: 201 });
            await request('POST', '/sessions/' + s.id + '/snapshot', { status: 201 });
            await request('POST', '/sessions/' + other.id + '/snapshot', { status: 201 });
            const rec = await remove({ scope: 'session', session_id: s.id });
            assert.equal(rec.erased.run_session_snapshots, 2);
            assert.equal(await count('run_session_snapshots', s.id), 0);
            assert.equal(await count('run_session_snapshots', other.id), 1, 'another session keeps its snapshot');
            const t2 = await open({ task_id: BETA });
            await request('POST', '/sessions/' + t2.id + '/snapshot', { status: 201 });
            const byTask = await remove({ scope: 'task', task_id: BETA });
            assert.equal(byTask.erased.run_session_snapshots, 1);
            assert.equal(await count('run_session_snapshots', t2.id), 0);
            await remove({ scope: 'session', session_id: other.id });
            assert.equal(await count('run_session_snapshots', other.id), 0);
        });

        await check('a capture that read the session before its deletion finished leaves no snapshot of it behind', async () => {
            const s = await open({ task_id: ALPHA });
            await request('POST', '/sessions/' + s.id + '/end');
            await t.db.exec('UPDATE run_sessions SET task_origins = $2::jsonb WHERE id = $1', [s.id, JSON.stringify(['https://erased.example.test'])]);
            // Capture has read the ended session; the deletion runs to its end before capture writes its snapshot.
            const maybe = t.db.maybe;
            let erased = null;
            t.db.maybe = async function (sql, args) {
                if (!erased && /^SELECT MAX\(id\) AS max FROM run_session_actions/.test(sql) && args && args[0] === s.id) {
                    erased = await remove({ scope: 'session', session_id: s.id });
                }
                return maybe.call(this, sql, args);
            };
            let captured;
            try { captured = await t.call('POST', '/api/v1/sessions/' + s.id + '/snapshot', { ...owner, body: {} }); } finally { t.db.maybe = maybe; }
            assert.ok(erased, 'the deletion ran between the capture\'s read and its insert');
            assert.equal(erased.erased.run_sessions, 1, 'the session itself was erased');
            assert.equal(captured.status, 404, captured.text);
            assert.equal(await count('run_session_snapshots', s.id), 0, 'no snapshot of the erased session was written');
            assert.equal(Number(await t.db.value('SELECT count(*) FROM run_session_snapshots WHERE task_origins::text LIKE $1', ['%erased.example.test%'])), 0);
            const part = await require('../server/account-data').create({ db: t.db }).exportPart(subject);
            const snaps = part.files.find((f) => f.name === 'snapshots.json');
            assert.ok(!snaps || !snaps.content.some((r) => r.session_id === s.id), 'the account export carries nothing of the erased session');
            // The parent relationship is the database's own: a snapshot of a session that is not there is refused, and
            // erasing a session takes its snapshots with it.
            await assert.rejects(t.db.exec(`INSERT INTO run_session_snapshots (id, session_id, owner, kind, template, width, height, ttl_s, idle_s, created_at)
                VALUES ('snap_orphan', $1, $2, 'browser', 'browser', 1280, 720, 900, 60, 1)`, [s.id, `user:${subject}`]), (e) => e.code === '23503');
            const kept = await open();
            await request('POST', '/sessions/' + kept.id + '/snapshot', { status: 201 });
            await request('POST', '/sessions/' + kept.id + '/end');
            await t.db.exec('DELETE FROM run_sessions WHERE id = $1', [kept.id]);
            assert.equal(await count('run_session_snapshots', kept.id), 0, 'its snapshot went with the session');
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
            await t.app.locals.sessions.appendOutput(s.id, 'stderr', 'oops\n');
            const rec = await remove({ scope: 'all' });
            assert.equal(rec.revoked.sessions_stopped, 1);
            assert.equal(rec.erased.session_output_chunks, 1, 'the record names the erased output');
            assert.equal(await count('session_output_chunks', s.id), 0);
            assert.ok(rec.erased.run_sessions >= 1);
            assert.ok(rec.complete);
            assert.equal(desks.desktops.size, 0);
            assert.equal(await count('run_sessions', s.id), 0);
            assert.equal(Number((await t.db.one('SELECT count(*)::int AS n FROM run_sessions WHERE owner = $1', ['user:' + subject])).n), 0);
        });
        await check('a scope named after an inherited object key is refused with 422, not a 500', async () => {
            for (const scope of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) await remove({ scope }, { status: 422 });
        });

        await check('two deletions of one session at once: neither reports a hold that is not there', async () => {
            const s = await open();
            let open_; desks.gate = new Promise((r) => { open_ = r; });
            const first = new Promise((r) => { desks.entered = r; });
            const a = t.call('POST', '/api/v1/deletions', { ...owner, body: { scope: 'session', session_id: s.id } });
            await first;   // the first is stopping the desk, and Bot has not answered yet
            const second = new Promise((r) => { desks.entered = r; });
            const b = t.call('POST', '/api/v1/deletions', { ...owner, body: { scope: 'session', session_id: s.id } });
            await second;  // the second read the session before the first erased it
            desks.entered = null; desks.gate = null; open_();
            for (const r of await Promise.all([a, b])) {
                assert.equal(r.status, 200, r.text);
                assert.deepEqual([r.json.complete, r.json.held], [true, []]);
            }
            assert.equal(await count('run_sessions', s.id), 0);
        });

        await check('Bot answers 503 to the desk end: the session is held and its cleanup queued, not erased as done', async () => {
            const s = await open();
            const desk = (await request('GET', '/sessions/' + s.id)).placement.desk;
            await t.app.locals.sessions.appendOutput(s.id, 'stdout', 'what the desk printed');
            desks.failEnd = 1;
            const rec = await remove({ scope: 'session', session_id: s.id });
            assert.deepEqual([rec.complete, rec.held], [false, [{ session_id: s.id, reason: 'desk_cleanup' }]]);
            assert.equal(rec.erased.session_output_chunks, 1, 'the record names the erased output');
            assert.equal(await count('session_output_chunks', s.id), 0, 'its process output is erased already, not kept with the held row');
            // A late write to the held row is refused: the erased output does not grow back after the deletion.
            await assert.rejects(() => t.app.locals.sessions.appendOutput(s.id, 'stdout', 'printed after the deletion'),
                (e) => e.status === 409 && e.code === 'run.session.output_ended');
            assert.equal(await count('session_output_chunks', s.id), 0, 'nothing appended to the deleted session');
            assert.ok(desks.desktops.has(desk), 'the desk is still running on its machine');
            const row = await t.db.one('SELECT machine, desk, desk_cleanup_after FROM run_sessions WHERE id = $1', [s.id]);
            assert.ok(row.machine && row.desk && row.desk_cleanup_after != null, 'Run still knows the desk and will end it');
            assert.equal(await count('run_session_actions', s.id), 0, 'the timeline is erased already');
            // The cleanup sweep ends the desk; the same request then finishes.
            await t.db.exec('UPDATE run_sessions SET desk_cleanup_after = 0 WHERE id = $1', [s.id]);
            await t.app.locals.sessions.tick();
            assert.ok(!desks.desktops.has(desk), 'the sweep ended the desk');
            await t.db.exec('UPDATE run_sessions SET desk_cleanup_after = NULL WHERE id = $1', [s.id]);
            assert.equal((await remove({ scope: 'session', session_id: s.id })).complete, true);
        });

        await check('all: a desk Bot may still be starting is held, not erased with its cleanup', async () => {
            const s = await open();
            const other = await open();
            await t.db.exec("UPDATE run_sessions SET state = 'starting' WHERE id = $1", [s.id]);
            const rec = await remove({ scope: 'all' });
            assert.deepEqual([rec.complete, rec.held], [false, [{ session_id: s.id, reason: 'desk_cleanup' }]]);
            const kept = await t.db.one('SELECT machine, desk, desk_cleanup_after FROM run_sessions WHERE id = $1', [s.id]);
            assert.ok(kept.machine && kept.desk && kept.desk_cleanup_after != null, 'the delayed desk cleanup is still queued');
            assert.equal(await count('run_session_actions', s.id), 0);
            assert.equal(await count('run_sessions', other.id), 0, 'everything else is erased now');
            await t.db.exec('UPDATE run_sessions SET desk_cleanup_after = NULL WHERE id = $1', [s.id]);
            const again = await remove({ scope: 'all' });
            assert.equal(again.complete, true);
            assert.equal(Number((await t.db.one('SELECT count(*)::int AS n FROM run_sessions WHERE owner = $1', ['user:' + subject])).n), 0);
        });

        await check('workspace: Bot answers 503 to the desk end: the desk with the sign-ins is held, not reported complete', async () => {
            const ACT2 = 'act_01JZ0000000000000000000002';
            const s = await open({}, '?template=kept-browser&actor=' + ACT2, actor);
            const desk = (await request('GET', '/sessions/' + s.id)).placement.desk;
            desks.failEnd = 1;
            const rec = await remove({ scope: 'workspace', actor_id: ACT2 });
            assert.ok(desks.desktops.has(desk), 'Bot did not end the desk');
            assert.deepEqual([rec.complete, rec.held], [false, [{ session_id: s.id, reason: 'desk_cleanup' }]]);
            const again = await remove({ scope: 'workspace', actor_id: ACT2 });
            assert.deepEqual([again.complete, again.held], [false, [{ session_id: s.id, reason: 'desk_cleanup' }]], 'a repeat still holds it while the cleanup is due');
            await t.db.exec('UPDATE run_sessions SET desk_cleanup_after = 0 WHERE id = $1', [s.id]);
            await t.app.locals.sessions.tick();
            assert.ok(!desks.desktops.has(desk), 'the sweep ended the desk');
            await t.db.exec('UPDATE run_sessions SET desk_cleanup_after = NULL WHERE id = $1', [s.id]);
            assert.equal((await remove({ scope: 'workspace', actor_id: ACT2 })).complete, true);
            await remove({ scope: 'agent', actor_id: ACT2 });
        });

        await check('all: a session opened while the deletion waits on Bot is stopped too, not erased with its desk running', async () => {
            const first = await open();
            let release; desks.gate = new Promise((r) => { release = r; });
            const entered = new Promise((r) => { desks.entered = r; });
            const pending = t.call('POST', '/api/v1/deletions', { ...owner, body: { scope: 'all' } });
            await entered;  // the deletion is stopping the first desk, and Bot has not answered yet
            desks.entered = null;
            const late = await open();
            const lateDesk = (await request('GET', '/sessions/' + late.id)).placement.desk;
            desks.gate = null; release();
            const r = await pending;
            assert.equal(r.status, 200, r.text);
            assert.ok(!desks.desktops.has(lateDesk), 'the desk opened meanwhile was stopped');
            assert.equal(r.json.complete, true);
            for (const s of [first, late]) assert.equal(await count('run_sessions', s.id), 0);
        });

        for (const scope of ['all', 'agent']) await check(`${scope}: a guest loses the controls before the desk is stopped`, async () => {
            const ACT3 = 'act_01JZ0000000000000000000003';
            const s = scope === 'agent' ? await open({}, '?template=kept-browser&actor=' + ACT3, actor) : await open();
            await share(s);
            let release; desks.gate = new Promise((r) => { release = r; });
            // Read the share as the stop starts, from the stop's own context (PGlite is one connection, and the agent's
            // stop runs inside its profile lock's transaction).
            let shares;
            const entered = new Promise((r) => { desks.entered = () => { shares = t.db.one('SELECT count(*)::int AS n FROM run_session_control_guests WHERE session_id = $1', [s.id]); r(); }; });
            const pending = t.call('POST', '/api/v1/deletions', { ...owner, body: scope === 'agent' ? { scope, actor_id: ACT3 } : { scope } });
            await entered;  // Bot is slow to end the desk
            desks.entered = null;
            assert.equal(Number((await shares).n), 0, 'the share still stood while the desk was being stopped');
            // With no transaction held (all), the guest's own command can be tried while the desk stops.
            const sent = scope === 'all' ? await t.call('POST', '/api/v1/sessions/' + s.id + '/commands', { ...guest, body: { id: 'guest-late', kind: 'browser', value: { action: 'read' } } }) : null;
            desks.gate = null; release();
            const r = await pending;
            assert.equal(r.status, 200, r.text);
            if (sent) assert.equal(sent.status, 404, 'the guest could still drive the desk while it was being deleted: ' + sent.text);
            assert.equal(r.json.revoked.shares, 1);
        });

        await check('view: a guest command already past the route check is refused once the share is gone', async () => {
            const s = await open();
            await share(s);
            const row = await t.app.locals.sessions.get(s.id);   // the guest's command read the session before the deletion
            const exec = t.db.exec;
            let late = null;
            t.db.exec = async function (sql, params) {
                const n = await exec.call(this, sql, params);
                if (/^DELETE FROM run_session_control_guests WHERE session_id = \$1 AND subject/.test(sql) && !late) {
                    late = t.app.locals.sessions.act(row, { id: 'guest-inflight', kind: 'browser', value: { action: 'read' } }, { kind: 'person', subject: guestId })
                        .then((v) => ({ ok: v }), (e) => ({ code: e.code }));
                    await late;
                }
                return n;
            };
            try { await remove({ scope: 'view', session_id: s.id, subject: guestId }); } finally { t.db.exec = exec; }
            assert.deepEqual(await late, { code: 'run.session.control_held' }, 'the command was sent after the share was revoked');
            await request('POST', '/sessions/' + s.id + '/end');
        });

        // A guest on someone else's session is named in its timeline (each command they sent, each lease they held):
        // their own `all`, and their account's erasure, take those lines with them; the owner's stay.
        for (const how of ['all', 'account']) await check(`${how}: a guest's lines in another person's timeline go with the guest, the owner's stay`, async () => {
            const visitor = ids.newId('user');
            const as = { token: t.network.signUser({ subject: visitor }) };
            const s = await open();
            await request('POST', '/sessions/' + s.id + '/commands', { body: { id: 'owner-read', kind: 'browser', value: { action: 'read' } } });
            await request('POST', '/sessions/' + s.id + '/control/grant', { body: { holder: { kind: 'person', subject: visitor } } });
            const sent = await request('POST', '/sessions/' + s.id + '/commands', { as, body: { id: 'guest-read', kind: 'browser', value: { action: 'read' } } });
            assert.equal(sent.result, 'ack', 'set-up: the guest drove the desk');
            // Only an AI holder asks for a blind sign-in, so no fill request can name the guest.
            await request('POST', '/sessions/' + s.id + '/fill-requests', { as, body: { origin: 'https://guest.example' }, status: 403 });
            const named = async () => Number((await t.db.one('SELECT count(*)::int AS n FROM run_session_actions WHERE session_id = $1 AND actor_subject = $2', [s.id, visitor])).n);
            assert.ok(await named() >= 2, 'set-up: the timeline names the guest for the lease and the command');
            const lines = async () => (await t.db.many('SELECT id FROM run_session_actions WHERE session_id = $1 AND actor_subject <> $2 ORDER BY id', [s.id, visitor])).map((r) => Number(r.id));
            const mine = await lines();
            let erased;
            if (how === 'all') erased = (await remove({ scope: 'all' }, { as })).erased;
            else erased = (await require('../server/account-data').create({ db: t.db, log: { log() {}, warn() {}, error() {} } }).erase([visitor])).erased;
            assert.equal(await named(), 0, "the guest's id left the owner's timeline");
            assert.ok(erased.run_session_actions >= 2, `the record counts them: ${JSON.stringify(erased)}`);
            const after = await lines();
            assert.deepEqual(after.slice(0, mine.length), mine, "the owner's own lines stay");
            assert.ok(after.length <= mine.length + 1, 'beside them, at most the line of the controls going back to the owner');
            assert.ok(!JSON.stringify((await request('GET', '/sessions/' + s.id + '/timeline?limit=100')).actions).includes(visitor), 'the owner no longer reads the guest in the timeline');
            await request('POST', '/sessions/' + s.id + '/end');
        });

        // The guest's erasure, each way: their own `all`, or their account's deletion.
        const eraseGuest = async (how, visitor, as) => (how === 'all' ? await remove({ scope: 'all' }, { as })
            : await require('../server/account-data').create({ db: t.db, outbox: t.app.locals.outbox, log: { log() {}, warn() {}, error() {} } }).erase([visitor]));
        const guestLines = async (id, visitor) => Number((await t.db.one('SELECT count(*)::int AS n FROM run_session_actions WHERE session_id = $1 AND actor_subject = $2', [id, visitor])).n);
        const storedLease = async (id) => (await t.db.one('SELECT control_lease FROM run_sessions WHERE id = $1', [id])).control_lease;

        // The session row's lease names its holder too: controls an erased guest held go back to the owner (as `view`
        // takes them back), with the change's event; an ended session's stored lease no longer names them either.
        for (const how of ['all', 'account']) await check(`${how}: the controls an erased guest held go back to the owner, and no lease names them`, async () => {
            const visitor = ids.newId('user');
            const as = { token: t.network.signUser({ subject: visitor }) };
            const s = await open();
            const ended = await open();
            for (const one of [s, ended]) await request('POST', '/sessions/' + one.id + '/control/grant', { body: { holder: { kind: 'person', subject: visitor } } });
            await request('POST', '/sessions/' + ended.id + '/end');
            assert.equal((await storedLease(ended.id)).holder.subject, visitor, 'set-up: the ended session stored the guest as its holder');
            const before = (await storedLease(s.id)).seq;
            await eraseGuest(how, visitor, as);
            for (const one of [s, ended]) assert.ok(!JSON.stringify(await storedLease(one.id)).includes(visitor), `${one.id}: the stored lease no longer names the guest`);
            const lease = (await request('GET', '/sessions/' + s.id + '/control')).lease;
            assert.deepEqual(lease.holder, { kind: 'person', subject }, 'the owner holds the controls again');
            assert.equal(lease.seq, before + 1, 'a new epoch: a command of the guest still on its way is not sent');
            assert.equal((await storedLease(ended.id)).holder.kind, 'nobody');
            const event = await t.db.maybe(`SELECT envelope FROM run_events_outbox WHERE event_id = $1`, [`run:${s.id}:control-lease:${lease.seq}`]);
            assert.ok(event, 'run.session.control_lease_changed is written with the hand-back');
            assert.ok(!JSON.stringify(event.envelope).includes(visitor), 'and it does not name the guest');
            const sent = await request('POST', '/sessions/' + s.id + '/commands', { body: { id: 'owner-after', kind: 'browser', value: { action: 'read' } } });
            assert.equal(sent.result, 'ack', 'the owner drives their desk at once, without waiting for the lease to run out');
            assert.equal(await guestLines(s.id, visitor), 0);
            await request('POST', '/sessions/' + s.id + '/end');
        });

        // LATE: the guest's command was sent before the erasure and its reply comes after it.
        for (const how of ['all', 'account']) await check(`${how}: a guest's command answered after their erasure writes no line naming them`, async () => {
            const visitor = ids.newId('user');
            const as = { token: t.network.signUser({ subject: visitor }) };
            const s = await open();
            await request('POST', '/sessions/' + s.id + '/control/grant', { body: { holder: { kind: 'person', subject: visitor } } });
            let reply;
            desks.actGate = new Promise((resolve) => { reply = resolve; });
            const sent = new Promise((resolve) => { desks.actEntered = resolve; });
            const pending = t.call('POST', '/api/v1/sessions/' + s.id + '/commands', { ...as, body: { id: 'slow-guest', kind: 'browser', value: { action: 'read' } } });
            await sent;
            await eraseGuest(how, visitor, as);
            assert.equal(await guestLines(s.id, visitor), 0, 'set-up: the erasure took their lines');
            reply();
            assert.equal((await pending).status, 200, 'the command had reached the desk');
            desks.actEntered = null;
            assert.equal(await guestLines(s.id, visitor), 0, 'the late reply named the erased guest in the owner\'s timeline');
            await request('POST', '/sessions/' + s.id + '/end');
        });

        // CHANGED WHILE IT WAITED: the route found the guest's share, then the erasure took it before the command or the
        // control request was made. Neither is sent or takes the desk, and neither writes a line naming them.
        for (const how of ['all', 'account']) await check(`${how}: a guest whose share went after the route's check neither drives nor takes the desk, nor is named`, async () => {
            const visitor = ids.newId('user');
            const as = { token: t.network.signUser({ subject: visitor }) };
            const s = await open();
            await request('POST', '/sessions/' + s.id + '/control/grant', { body: { holder: { kind: 'person', subject: visitor } } });
            await request('POST', '/sessions/' + s.id + '/control/grant', { body: { holder: { kind: 'nobody' } } });
            const checked = await t.app.locals.sessions.get(s.id);   // what the route read before the erasure
            await eraseGuest(how, visitor, as);
            const guestActor = { kind: 'person', subject: visitor };
            await assert.rejects(t.app.locals.sessions.requestControl(checked, guestActor), (e) => e.code === 'run.session.control_held');
            assert.equal((await storedLease(s.id)).holder.kind, 'nobody', 'the erased guest did not take the free desk');
            await assert.rejects(t.app.locals.sessions.act(await t.app.locals.sessions.get(s.id), { id: 'late-guest', kind: 'browser', value: { action: 'read' } }, guestActor), (e) => e.code === 'run.session.control_held');
            assert.equal(await guestLines(s.id, visitor), 0, 'no line names the erased guest');
            await request('POST', '/sessions/' + s.id + '/end');
        });

        // What the erasure removes with the guest, their export gives them first.
        await check("export: the timeline lines that name a person are in their export", async () => {
            const visitor = ids.newId('user');
            const as = { token: t.network.signUser({ subject: visitor }) };
            const s = await open();
            await request('POST', '/sessions/' + s.id + '/control/grant', { body: { holder: { kind: 'person', subject: visitor } } });
            await request('POST', '/sessions/' + s.id + '/commands', { as, body: { id: 'guest-export', kind: 'browser', value: { action: 'read' } } });
            const part = await require('../server/account-data').create({ db: t.db, log: { log() {}, warn() {}, error() {} } }).exportPart(visitor);
            const file = part.files.find((f) => f.name === 'session-actions.json');
            assert.ok(file, `session-actions.json is in the part: ${part.files.map((f) => f.name)}`);
            assert.deepEqual(file.content.map((r) => r.command_id).sort(), ['control:' + (await storedLease(s.id)).seq, 'guest-export'].sort());
            assert.ok(file.content.every((r) => r.session_id === s.id));
            await request('POST', '/sessions/' + s.id + '/end');
        });

        // A desktop on OpenVibe's machines whose settle Billing could not take yet (server/sessions/billing.js): its row is
        // what settleDue retries from, so erasing it would leave the minutes uncharged and the hold never given back.
        for (const scope of ['session', 'all']) await check(`${scope}: a session whose money Billing has not settled yet keeps its row until it is settled`, async () => {
            const s = await open();
            await request('POST', '/sessions/' + s.id + '/end');
            await t.db.exec("UPDATE run_sessions SET billing_state = 'held', billing_hold_id = $2, billing_retry_at = 0 WHERE id = $1", [s.id, 'hld_01JZ0000000000000000000001']);
            const body = scope === 'all' ? { scope } : { scope, session_id: s.id };
            const rec = await remove(body);
            assert.deepEqual([rec.complete, rec.held], [false, [{ session_id: s.id, reason: 'billing' }]]);
            const kept = await t.db.one('SELECT billing_state, billing_hold_id FROM run_sessions WHERE id = $1', [s.id]);
            assert.deepEqual(kept, { billing_state: 'held', billing_hold_id: 'hld_01JZ0000000000000000000001' }, 'the row settleDue retries from is kept');
            assert.equal(await count('run_session_actions', s.id), 0, 'the timeline is erased already');
            // Billing settles it on a later try; the same request then finishes.
            await t.db.exec("UPDATE run_sessions SET billing_state = 'settled' WHERE id = $1", [s.id]);
            const again = await remove(body);
            assert.deepEqual([again.complete, again.held], [true, []]);
            assert.equal(await count('run_sessions', s.id), 0);
        });
    } finally { await t.close(); }
    done();
})();
