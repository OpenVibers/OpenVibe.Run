'use strict';
// Scoped deletion (plan new 53): a session held because Bot may still hold its desk is erased by the desk cleanup sweep
// once the desk has closed, so nobody has to send the request again. A failed cleanup erases nothing, a session
// nobody deleted keeps its row, and a desktop whose money Billing has not settled keeps its row for settleDue.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

function fakeDesks() {
    const desktops = new Map();
    const out = {
        desktops, failEnd: 0, gate: null, entered: null, ends: 0,
        enabled: true,
        async hosts() { return [{ machine_id: 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C', trust: 'first-party', shared: true, online: true, free: 9 }]; },
        async lease(_host, subject, body) { desktops.set(body.desk, { subject, profile: { cookies: [], origins: [] } }); return body; },
        async get(_host, desk) { return desktops.get(desk) || null; },
        async end(_host, desk) {
            out.ends++;
            if (out.gate) { if (out.entered) out.entered(); await out.gate; }
            if (out.failEnd > 0) { out.failEnd--; throw Object.assign(new Error('Bot answered HTTP 503'), { status: 503, code: 'run.session.bot_refused' }); }
            return desktops.delete(desk) ? { ended: true } : null;
        },
        async act(_host, _desk, _subject, command) { return { id: command.id, result: 'ack', data: { done: true } }; },
    };
    return out;
}

(async () => {
    const desks = fakeDesks();
    const t = await boot({ env: { RUN_SCOPED_DELETION: '1' }, appOpts: { desks } });
    const subject = ids.newId('user');
    const owner = { token: t.network.signUser({ subject }) };
    const sessions = t.app.locals.sessions;
    async function request(method, path, { body, status = 200 } = {}) {
        const r = await t.call(method, '/api/v1' + path, { ...owner, body });
        assert.equal(r.status, status, method + ' ' + path + ': ' + r.text);
        return r.json;
    }
    const remove = (body) => request('POST', '/deletions', { body });
    async function open() {
        const s = await request('POST', '/sessions', { body: { kind: 'browser' }, status: 201 });
        await sessions.tick();
        const row = await request('GET', '/sessions/' + s.id);
        assert.equal(row.state, 'running');
        return { id: s.id, desk: row.placement.desk };
    }
    const count = async (table, id) => Number((await t.db.one(`SELECT count(*)::int AS n FROM ${table} WHERE ${table === 'run_sessions' ? 'id' : 'session_id'} = $1`, [id])).n);
    // The sweep ends desks in the background; wait (bounded) until the condition holds.
    async function until(condition) {
        for (let i = 0; i < 200; i++) { if (await condition()) return; await new Promise((r) => setTimeout(r, 10)); }
        assert.fail('timed out waiting for the cleanup sweep');
    }
    // One sweep pass with the clock moved past the cleanup's due time, waited until its desk end has answered.
    async function sweep() {
        const before = desks.ends;
        t.clock.offset += 61_000;
        await sessions.tick();
        await until(() => desks.ends > before);
    }

    try {
        await check('Bot fails the end: the session is held, a failed sweep keeps it, the next sweep erases it unasked', async () => {
            const s = await open();
            desks.failEnd = 1;
            const rec = await remove({ scope: 'session', session_id: s.id });
            assert.deepEqual([rec.complete, rec.held], [false, [{ session_id: s.id, reason: 'desk_cleanup' }]]);
            desks.failEnd = 1;
            await sweep();
            await until(async () => (await t.db.one('SELECT desk_cleanup_after FROM run_sessions WHERE id = $1', [s.id])).desk_cleanup_after != null);
            assert.ok(desks.desktops.has(s.desk), 'the desk still runs');
            assert.equal(await count('run_sessions', s.id), 1, 'a failed cleanup erases nothing');
            await sweep();
            await until(async () => await count('run_sessions', s.id) === 0);
            assert.ok(!desks.desktops.has(s.desk), 'the desk was ended first');
            for (const table of ['run_session_actions', 'run_session_fill_requests', 'run_session_control_guests']) assert.equal(await count(table, s.id), 0, table);
            await request('GET', '/sessions/' + s.id, { status: 404 });
        });

        await check('the deletion arrives while the sweep waits on Bot: the sweep still erases it when Bot answers', async () => {
            const s = await open();
            desks.failEnd = 1;
            await request('POST', '/sessions/' + s.id + '/end');
            await t.db.exec('UPDATE run_sessions SET desk_cleanup_after = $2 WHERE id = $1', [s.id, Date.now() + t.clock.offset]);
            let release; desks.gate = new Promise((r) => { release = r; });
            const entered = new Promise((r) => { desks.entered = r; });
            await sessions.tick();
            await entered;   // the sweep read the row before the deletion marked it
            const rec = await remove({ scope: 'session', session_id: s.id });
            assert.deepEqual([rec.complete, rec.held], [false, [{ session_id: s.id, reason: 'desk_cleanup' }]]);
            desks.gate = null; desks.entered = null; release();
            await until(async () => await count('run_sessions', s.id) === 0);
            assert.ok(!desks.desktops.has(s.desk));
        });

        await check('a session nobody deleted keeps its row when its desk cleanup runs', async () => {
            const s = await open();
            desks.failEnd = 1;
            await request('POST', '/sessions/' + s.id + '/end');
            await t.db.exec('UPDATE run_sessions SET desk_cleanup_after = $2 WHERE id = $1', [s.id, Date.now() + t.clock.offset]);
            await sweep();
            await until(async () => (await t.db.one('SELECT desk_cleanup_after FROM run_sessions WHERE id = $1', [s.id])).desk_cleanup_after == null);
            assert.ok(!desks.desktops.has(s.desk), 'the desk closed');
            assert.equal(await count('run_sessions', s.id), 1, 'the session is still there');
            assert.equal((await request('GET', '/sessions/' + s.id)).state, 'ended');
        });

        await check('all: a held desk that was still starting is erased by the sweep, and nothing of the person is left', async () => {
            const s = await open();
            await t.db.exec("UPDATE run_sessions SET state = 'starting' WHERE id = $1", [s.id]);
            const rec = await remove({ scope: 'all' });
            assert.deepEqual([rec.complete, rec.held], [false, [{ session_id: s.id, reason: 'desk_cleanup' }]]);
            await sweep();
            await until(async () => Number((await t.db.one('SELECT count(*)::int AS n FROM run_sessions WHERE owner = $1', ['user:' + subject])).n) === 0);
            assert.ok(!desks.desktops.has(s.desk));
        });

        await check('a desktop whose money Billing has not settled: the sweep ends its desk but keeps the row, a resend once settled erases it', async () => {
            const s = await open();
            // As main's desktop billing leaves an ended desktop until settleDue has settled its hold (server/sessions/billing.js).
            await t.db.exec("UPDATE run_sessions SET billing_state = 'held', billing_hold_id = 'hold_1' WHERE id = $1", [s.id]);
            desks.failEnd = 1;
            const rec = await remove({ scope: 'session', session_id: s.id });
            assert.deepEqual([rec.complete, rec.held], [false, [{ session_id: s.id, reason: 'desk_cleanup' }]]);
            await sweep();
            await until(async () => (await t.db.one('SELECT desk_cleanup_after FROM run_sessions WHERE id = $1', [s.id])).desk_cleanup_after == null);
            assert.ok(!desks.desktops.has(s.desk), 'the desk closed');
            const kept = await t.db.one('SELECT billing_state, billing_hold_id FROM run_sessions WHERE id = $1', [s.id]);
            assert.deepEqual([kept.billing_state, kept.billing_hold_id], ['held', 'hold_1'], 'the unsettled money row stays for settleDue');
            const again = await remove({ scope: 'session', session_id: s.id });
            assert.deepEqual([again.complete, again.held], [false, [{ session_id: s.id, reason: 'billing' }]]);
            await t.db.exec("UPDATE run_sessions SET billing_state = 'settled' WHERE id = $1", [s.id]);
            const last = await remove({ scope: 'session', session_id: s.id });
            assert.deepEqual([last.complete, last.held], [true, []]);
            assert.equal(await count('run_sessions', s.id), 0);
            await request('GET', '/sessions/' + s.id, { status: 404 });
        });

        await check('the erase after the cleanup fails once: the cleanup stays due, and the next sweep erases the session', async () => {
            const s = await open();
            desks.failEnd = 1;
            const rec = await remove({ scope: 'session', session_id: s.id });
            assert.deepEqual([rec.complete, rec.held], [false, [{ session_id: s.id, reason: 'desk_cleanup' }]]);
            // The database fails the sweep's erase of the row once (a dropped connection, a lock timeout), in the real
            // transaction: what it did before the failure is rolled back. `settled` answers once that transaction ended.
            const realTx = t.db.tx;
            let failErase = 1; let settled;
            t.db.tx = (fn) => {
                let erasing = false;
                const ran = realTx.call(t.db, (tx) => fn(new Proxy(tx, {
                    get(o, k) {
                        if (k !== 'exec') { const v = o[k]; return typeof v === 'function' ? v.bind(o) : v; }
                        return async (sql, params) => {
                            if (sql.startsWith('DELETE FROM run_sessions WHERE id = $1')) {
                                erasing = true;
                                if (failErase > 0) { failErase--; throw Object.assign(new Error('connection terminated'), { code: '57P01' }); }
                            }
                            return o.exec(sql, params);
                        };
                    },
                })));
                ran.then(() => erasing && settled && settled(), () => erasing && settled && settled());
                return ran;
            };
            try {
                let erased = new Promise((r) => { settled = r; });
                t.clock.offset += 61_000;
                await sessions.tick();
                await erased;
                assert.ok(!desks.desktops.has(s.desk), 'the desk was ended');
                assert.equal(await count('run_sessions', s.id), 1, 'the failed erase kept the row');
                const row = await t.db.one('SELECT desk_cleanup_after, erase_after_cleanup FROM run_sessions WHERE id = $1', [s.id]);
                assert.ok(row.desk_cleanup_after != null, 'the cleanup is still due, so a sweep comes back to it');
                assert.ok(row.erase_after_cleanup != null, 'the deletion is still marked');
                erased = new Promise((r) => { settled = r; });
                const before = desks.ends;
                t.clock.offset += 61_000;
                await sessions.tick();
                assert.ok(desks.ends > before, 'the next sweep takes the held session again');
                await erased;
                assert.equal(await count('run_sessions', s.id), 0, 'the next sweep erased it');
                for (const table of ['run_session_actions', 'run_session_fill_requests', 'run_session_control_guests']) assert.equal(await count(table, s.id), 0, table);
                await request('GET', '/sessions/' + s.id, { status: 404 });
            } finally { t.db.tx = realTx; }
        });
    } finally { await t.close(); }
    done();
})();
