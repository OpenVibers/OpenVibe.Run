'use strict';
/**
 * Drain before an update (server/drain.js; Agent Systems plan II.21 "Update and rollback"): while the operator's flag
 * file exists, Run admits no new session, job or race (the checks tick's own jobs are in checks.test.js), a repeat of
 * work already admitted still answers it, and /api/health says drained only once no admission is still settling.
 * Off by default.
 *
 *   node test/drain.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { loadConfig } = require('../server/config');

async function main() {
    const flag = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'run-drain-')), 'drain');
    // OV_OAUTH_CLIENT_SECRET lets Run ask Network about the race starter's project membership (as in races.test.js).
    const t = await boot({ env: { RUN_DRAIN_FILE: flag, OV_OAUTH_CLIENT_SECRET: 'run-test-secret' } });
    const project = contracts.ids.newId('project');
    const builder = { cap: ['run.job.submit'], project, sub: 'svc:builder' };
    const submit = (over = {}, key) => t.call('POST', '/api/v1/jobs', { body: t.request(over), ...builder, key });
    const jobCount = async () => Number(await t.db.value('SELECT COUNT(*) FROM run_jobs WHERE project_id = $1', [project]));
    const person = contracts.ids.newId('user');
    const asPerson = { token: t.network.signUser({ subject: person }) };
    const sessionCount = async () => Number(await t.db.value('SELECT COUNT(*) FROM run_sessions WHERE owner = $1', [`user:${person}`]));
    // A race is started by a first-party service for a person who is admin of the project.
    t.network.members.set(`${project} ${person}`, { role: 'admin' });
    const asRacer = {
        token: t.network.signService({ sub: 'svc:compare', cap: ['run.job.submit', 'run.job.read'] }),
        headers: { 'X-OV-Subject': person, 'X-OV-Project': project },
    };
    const raceBody = { prompt: 'Explain in two sentences why the sky is blue.', kind: 'chat', entrants: ['model:gpt-5-mini', 'model:glm-5.3'], budget: { usd: 0.2, wall_ms: 60_000, cpu_ms: 60_000, mem_bytes: 268_435_456 } };
    const outboxCount = async () => Number(await t.db.value('SELECT COUNT(*) FROM run_events_outbox'));
    const health = async () => {
        const r = await t.call('GET', '/api/health', { token: null });
        assert.strictEqual(r.status, 200, r.text);
        return r.json;
    };
    try {
        await check('off by default: no RUN_DRAIN_FILE means no drain path at all', async () => {
            assert.strictEqual(loadConfig({ NODE_ENV: 'test' }).drain.file, null);
            const h = await health();
            assert.deepStrictEqual([h.draining, h.drained, h.admissions_pending], [false, false, 0]);
        });

        let held, keyed, session;
        await check('no flag file: jobs and sessions are admitted as usual', async () => {
            const r = await submit();
            assert.strictEqual(r.status, 201, r.text);
            held = r.json.job.id;
            const k = await submit({}, 'retry-me');
            assert.strictEqual(k.status, 201, k.text);
            keyed = k.json.job.id;
            const s = await t.call('POST', '/api/v1/sessions', { ...asPerson, body: { kind: 'browser', idempotency_key: 'desk-1' } });
            assert.strictEqual(s.status, 201, s.text);
            session = s.json.id;
        });

        await check('flag file present: new jobs, sessions and races answer 503 run.draining with Retry-After and write nothing', async () => {
            fs.writeFileSync(flag, '');
            const [jobsBefore, sessionsBefore, outboxBefore] = [await jobCount(), await sessionCount(), await outboxCount()];
            const job = await submit({}, 'new-while-draining');
            assert.strictEqual(job.status, 503, job.text);
            assert.strictEqual(job.json.code, 'run.draining');
            assert.strictEqual(job.headers.get('retry-after'), '60');
            assert.match(job.headers.get('content-type'), /application\/problem\+json/);
            const session = await t.call('POST', '/api/v1/sessions', { ...asPerson, body: { kind: 'browser' } });
            assert.strictEqual(session.status, 503, session.text);
            assert.strictEqual(session.json.code, 'run.draining');
            assert.strictEqual(session.headers.get('retry-after'), '60');
            const race = await t.call('POST', '/api/v1/races', { ...asRacer, body: raceBody });
            assert.strictEqual(race.status, 503, race.text);
            assert.strictEqual(race.json.code, 'run.draining');
            assert.strictEqual(race.headers.get('retry-after'), '60');
            assert.strictEqual(await jobCount(), jobsBefore, 'no job row (nor a race child) was left behind');
            assert.strictEqual(await sessionCount(), sessionsBefore, 'no session row was left behind');
            assert.strictEqual(await outboxCount(), outboxBefore, 'no queued event either');
            const h = await health();
            assert.deepStrictEqual([h.draining, h.drained, h.admissions_pending], [true, true, 0]);
        });

        await check('while draining, a repeat of admitted work still answers it; the same key with other work is still 409', async () => {
            const again = await submit({}, 'retry-me');
            assert.strictEqual(again.status, 200, again.text);
            assert.deepStrictEqual([again.json.created, again.json.job.id], [false, keyed]);
            const other = await submit({ args: { width: 640 } }, 'retry-me');
            assert.strictEqual(other.status, 409, other.text);
            assert.strictEqual(other.json.code, 'run.idempotency.conflict');
            const s = await t.call('POST', '/api/v1/sessions', { ...asPerson, body: { kind: 'browser', idempotency_key: 'desk-1' } });
            assert.strictEqual(s.status, 200, s.text);
            assert.strictEqual(s.json.id, session);
        });

        await check('while draining, admitted work carries on: it is read, listed and cancelled as before', async () => {
            const read = await t.call('GET', `/api/v1/jobs/${held}`, { cap: ['run.job.read'], project, sub: 'svc:builder' });
            assert.strictEqual(read.status, 200, read.text);
            const sessions = await t.call('GET', '/api/v1/sessions', asPerson);
            assert.strictEqual(sessions.status, 200, sessions.text);
            assert.ok(sessions.json.sessions.some((s) => s.id === session));
            const cancel = await t.call('POST', `/api/v1/jobs/${held}/cancel`, { cap: ['run.job.cancel'], project, sub: 'svc:builder' });
            assert.strictEqual(cancel.status, 200, cancel.text);
            assert.strictEqual(cancel.json.state, 'cancelled');
        });

        /** Hold `obj[name]` at its next call until release() (then call `then`, the original by default). */
        const holdAt = (obj, name, then = null) => {
            const original = obj[name];
            let entered, release;
            const inside = new Promise((r) => { entered = r; });
            const gate = new Promise((r) => { release = r; });
            obj[name] = async (...a) => { entered(); await gate; return (then || original).apply(obj, a); };
            return { inside, release: () => { obj[name] = original; release(); } };
        };

        await check('/api/health says drained only once an admission already past the door has settled', async () => {
            fs.unlinkSync(flag);
            // A session admission held where it reads its compute pool (before its row is written; the pool is taken
            // as known), then the drain starts.
            const hold = holdAt(t.app.locals.broker, 'poolConfig', async () => ({}));
            const before = await sessionCount();
            let pending;
            try {
                pending = t.call('POST', '/api/v1/sessions?pool=gpu', { ...asPerson, body: { kind: 'browser' } });
                await hold.inside;
                fs.writeFileSync(flag, '');
                const during = await health();
                assert.deepStrictEqual([during.draining, during.drained, during.admissions_pending], [true, false, 1], 'not drained while an admission is open');
            } finally { hold.release(); }
            const r = await pending;
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(r.json.code, 'run.draining');
            assert.strictEqual(await sessionCount(), before, 'the admission that met the drain wrote no session');
            const after = await health();
            assert.deepStrictEqual([after.draining, after.drained, after.admissions_pending], [true, true, 0]);
        });

        await check('a job admission inside its transaction when the drain starts is pending, then rolled back', async () => {
            fs.unlinkSync(flag);
            // Held at its queued event, inside the transaction that wrote the row. (The test database has one
            // connection, so /api/health cannot answer while the transaction is open: the drain is read directly.)
            const hold = holdAt(t.app.locals.events, 'queued');
            const before = await jobCount();
            let pending;
            try {
                pending = submit({}, 'in-flight');
                await hold.inside;
                fs.writeFileSync(flag, '');
                const during = t.app.locals.drain.status();
                assert.deepStrictEqual([during.draining, during.drained, during.pending], [true, false, 1]);
            } finally { hold.release(); }
            const r = await pending;
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(r.json.code, 'run.draining');
            assert.strictEqual(await jobCount(), before, 'the job row was rolled back');
            assert.deepStrictEqual(t.app.locals.drain.status(), { configured: true, draining: true, drained: true, pending: 0 });
        });

        const sessionStore = require('../server/sessions/store');
        const ownersSessions = async (owner) => Number(await t.db.value('SELECT COUNT(*) FROM run_sessions WHERE owner = $1', [`user:${owner}`]));

        await check('session-fence: a session whose insert was still awaiting when the drain started is rolled back, not admitted', async () => {
            fs.unlinkSync(flag);
            const someone = contracts.ids.newId('user');
            const as = { token: t.network.signUser({ subject: someone }) };
            const original = sessionStore.insert;
            // The insert itself settles, then the drain starts before the admission does.
            sessionStore.insert = async (...a) => { const made = await original(...a); fs.writeFileSync(flag, ''); return made; };
            let r;
            try { r = await t.call('POST', '/api/v1/sessions', { ...as, body: { kind: 'browser', idempotency_key: 'fenced' } }); }
            finally { sessionStore.insert = original; }
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(r.json.code, 'run.draining');
            assert.strictEqual(r.headers.get('retry-after'), '60');
            assert.strictEqual(await ownersSessions(someone), 0, 'the session row was rolled back');
            const h = await health();
            assert.deepStrictEqual([h.draining, h.drained, h.admissions_pending], [true, true, 0]);
            // Its key was never taken: after the drain the same request is admitted as new.
            fs.unlinkSync(flag);
            const again = await t.call('POST', '/api/v1/sessions', { ...as, body: { kind: 'browser', idempotency_key: 'fenced' } });
            assert.strictEqual(again.status, 201, again.text);
        });

        await check('keyed-both-orders: a key another request takes while this one is past its lookup answers that session or 409, drain or not', async () => {
            if (fs.existsSync(flag)) fs.unlinkSync(flag);
            const db = t.app.locals.db;
            const original = db.maybe;
            /**
             * Request B misses at its idempotency lookup; then request A with the same key is admitted and, when `drainAfter`
             * is set, the drain starts, all before B writes. B's answer is the outcome.
             */
            const race = async ({ bodyA, bodyB, drainAfter, query = '' }) => {
                const someone = contracts.ids.newId('user');
                const as = { token: t.network.signUser({ subject: someone }) };
                let first = null;
                db.maybe = async function (sql, ...rest) {
                    const out = await original.call(this, sql, ...rest);
                    if (!first && /FROM run_sessions WHERE owner = \$1 AND idempotency_key = \$2/.test(sql)) {
                        db.maybe = original;
                        first = await t.call('POST', `/api/v1/sessions${query}`, { ...as, body: bodyA });
                        assert.strictEqual(first.status, 201, first.text);
                        if (drainAfter) fs.writeFileSync(flag, '');
                    }
                    return out;
                };
                let second;
                try { second = await t.call('POST', `/api/v1/sessions${query}`, { ...as, body: bodyB }); }
                finally { db.maybe = original; }
                const count = await ownersSessions(someone);
                if (fs.existsSync(flag)) fs.unlinkSync(flag);
                return { first, second, count };
            };
            const same = { kind: 'browser', idempotency_key: 'both' };
            const other = { kind: 'browser', width: 1024, idempotency_key: 'both' };
            for (const drainAfter of [false, true]) {
                const matching = await race({ bodyA: same, bodyB: same, drainAfter });
                assert.strictEqual(matching.second.status, 200, `matching, drain ${drainAfter}: ${matching.second.text}`);
                assert.strictEqual(matching.second.json.id, matching.first.json.id);
                assert.strictEqual(matching.count, 1);
                const conflict = await race({ bodyA: same, bodyB: other, drainAfter });
                assert.strictEqual(conflict.second.status, 409, `other work, drain ${drainAfter}: ${conflict.second.text}`);
                assert.strictEqual(conflict.second.json.code, 'run.idempotency.conflict');
                assert.strictEqual(conflict.count, 1);
            }
        });

        await check('keyed-both-orders: a matching pooled retry is answered while its pool cannot be read now, and during a drain', async () => {
            if (fs.existsSync(flag)) fs.unlinkSync(flag);
            const someone = contracts.ids.newId('user');
            const as = { token: t.network.signUser({ subject: someone }) };
            const broker = t.app.locals.broker;
            const original = broker.poolConfig;
            const body = { kind: 'browser', idempotency_key: 'pooled' };
            let made;
            broker.poolConfig = async () => ({});
            try { made = await t.call('POST', '/api/v1/sessions?pool=gpu', { ...as, body }); }
            finally { broker.poolConfig = original; }
            assert.strictEqual(made.status, 201, made.text);
            broker.poolConfig = async () => { throw Object.assign(new Error('pool settings unavailable'), { status: 503, code: 'run.compute.unavailable' }); };
            try {
                const retry = await t.call('POST', '/api/v1/sessions?pool=gpu', { ...as, body });
                assert.strictEqual(retry.status, 200, retry.text);
                assert.strictEqual(retry.json.id, made.json.id);
                fs.writeFileSync(flag, '');
                const draining = await t.call('POST', '/api/v1/sessions?pool=gpu', { ...as, body });
                assert.strictEqual(draining.status, 200, draining.text);
                assert.strictEqual(draining.json.id, made.json.id);
                const conflict = await t.call('POST', '/api/v1/sessions?pool=gpu', { ...as, body: { ...body, width: 1024 } });
                assert.strictEqual(conflict.status, 409, conflict.text);
                assert.strictEqual(conflict.json.code, 'run.idempotency.conflict');
            } finally { broker.poolConfig = original; }
            assert.strictEqual(await ownersSessions(someone), 1);
        });

        await check('flag file removed: work is admitted again, with no restart', async () => {
            fs.unlinkSync(flag);
            const r = await submit();
            assert.strictEqual(r.status, 201, r.text);
            const s = await t.call('POST', '/api/v1/sessions', { ...asPerson, body: { kind: 'browser' } });
            assert.strictEqual(s.status, 201, s.text);
            const race = await t.call('POST', '/api/v1/races', { ...asRacer, body: raceBody });
            assert.strictEqual(race.status, 201, race.text);
            const h = await health();
            assert.deepStrictEqual([h.draining, h.drained, h.admissions_pending], [false, false, 0]);
        });
    } finally {
        await t.close();
    }
    done();
}

main().catch((e) => { console.error(e); process.exit(1); });
