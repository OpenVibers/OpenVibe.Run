'use strict';
// Durable session snapshots (E2): POST captures the session's saved sign-ins plus its restore shape;
// GET reads them back; restore opens a fresh session of that shape whose desk imports the captured
// profile. Another person's snapshot is a 404, never a confirmation. Without Run's durable signing key
// an Actor session's snapshot stays honestly unavailable.
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const machine = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C';
    const desktops = new Map();
    const imports = new Set();
    let beforeLeaseReply = null;
    const hostsFor = new Map(); // a person's own machines, by bare subject; anyone else sees the shared first-party host
    const desks = {
        enabled: true,
        async hosts(who, kind) { return (hostsFor.get(who) || (() => [{ machine_id: machine, trust: 'first-party', shared: true, online: true, free: 4 }]))(kind); },
        async lease(_host, subject, body) {
            desktops.set(body.desk, { subject, session: body.session, profile: { cookies: [], origins: [] } });
            const hook = beforeLeaseReply;
            beforeLeaseReply = null;
            if (hook) await hook(body);
            return body;
        },
        async get(_host, desk) { return desktops.get(desk) || null; },
        async end(_host, desk) { return desktops.delete(desk) ? { ended: true } : null; },
        async act(_host, desk, subject, command) {
            const local = desktops.get(desk);
            assert.ok(local, 'Run must send to a leased desk');
            const ack = (data) => ({ id: command.id, result: 'ack', data });
            const action = command.value && command.value.action;
            if (action === 'profile_import') { imports.add(local.session); local.profile = structuredClone(command.value.profile); return ack({ done: true }); }
            if (action === 'profile_export') return ack(structuredClone(local.profile));
            return ack({});
        },
    };
    const t = await boot({ appOpts: { desks } });
    const sessions = t.app.locals.sessions;
    const subject = ids.newId('user');
    const other = ids.newId('user');
    const as = (s) => ({ token: t.network.signUser({ subject: s }) });
    const owner = as(subject);
    const stranger = as(other);
    const actorId = 'act_01JZ0000000000000000000009';
    async function call(method, path, opts = {}) {
        const r = await t.call(method, '/api/v1' + path, { ...opts });
        return r;
    }
    async function must(method, path, opts = {}, status = 200) {
        const r = await call(method, path, opts);
        assert.equal(r.status, status, method + ' ' + path + ': ' + r.text);
        return r.json;
    }
    try {
        let plain;
        await check('a plain session starts unavailable-free: no snapshot yet, capture, read back, restore', async () => {
            plain = await must('POST', '/sessions', { token: owner.token, body: { kind: 'browser' } }, 201);
            await sessions.tick();
            const before = await must('GET', `/sessions/${plain.id}/snapshot`, { token: owner.token });
            assert.deepStrictEqual(before, { available: true, snapshot: null, snapshots: [] });
            const made = await must('POST', `/sessions/${plain.id}/snapshot`, { token: owner.token, body: {} }, 201);
            assert.equal(made.snapshot.session_id, plain.id);
            assert.deepStrictEqual([made.snapshot.kind, made.snapshot.template, made.snapshot.actor_id], ['browser', 'browser', null]);
            assert.equal(made.snapshot.captured.machine, machine);
            const after = await must('GET', `/sessions/${plain.id}/snapshot`, { token: owner.token });
            assert.equal(after.snapshot.id, made.snapshot.id);
            assert.equal(after.snapshots.length, 1);
            const restored = await must('POST', `/sessions/${plain.id}/snapshot/restore`, { token: owner.token, body: {} }, 201);
            assert.notEqual(restored.id, plain.id);
            assert.equal(restored.state, 'placing');
            await sessions.tick();
            const current = await must('GET', `/sessions/${restored.id}`, { token: owner.token });
            assert.equal(current.state, 'running');
            assert.equal(current.placement.machine, machine);
            await must('POST', `/sessions/${restored.id}/end`, { token: owner.token, body: {} });
        });

        await check('a kept session snapshot flushes sign-ins; restore after end imports them on the new desk', async () => {
            const svc = { token: t.network.signService({ sub: 'svc:actor', cap: ['run.session.create', 'run.session.control'] }), headers: { 'X-OV-Subject': subject } };
            const kept = await must('POST', `/sessions?template=kept-browser&actor=${actorId}`, { ...svc, body: { kind: 'browser' } }, 201);
            await sessions.tick();
            const running = await must('GET', `/sessions/${kept.id}`, { token: owner.token });
            assert.equal(running.state, 'running');
            const desk = desktops.get(running.placement.desk);
            desk.profile.origins.push({ origin: 'https://snap.example.test', entries: [['page', 'kept text']] });
            const made = await must('POST', `/sessions/${kept.id}/snapshot`, { token: owner.token, body: {} }, 201);
            assert.equal(made.snapshot.actor_id, actorId);
            assert.ok(made.snapshot.captured.profile_updated_at, 'the capture flushed the saved sign-ins: ' + JSON.stringify(made.snapshot));
            // Restoring while the Actor's session is still open is the profile-busy conflict, not a silent second desk.
            const busy = await call('POST', `/sessions/${kept.id}/snapshot/restore`, { token: owner.token, body: {} });
            assert.equal(busy.status, 409, busy.text);
            await must('POST', `/sessions/${kept.id}/end`, { token: owner.token, body: {} });
            const restored = await must('POST', `/sessions/${kept.id}/snapshot/restore`, { token: owner.token, body: { snapshot_id: made.snapshot.id } }, 201);
            await sessions.tick();
            const current = await must('GET', `/sessions/${restored.id}`, { token: owner.token });
            assert.equal(current.state, 'running');
            const restoredDesk = desktops.get(current.placement.desk);
            assert.deepStrictEqual(restoredDesk.profile.origins, [{ origin: 'https://snap.example.test', entries: [['page', 'kept text']] }], 'the new desk imported the captured sign-ins');
            await must('POST', `/sessions/${restored.id}/end`, { token: owner.token, body: {} });
        });

        await check('pending snapshot restore verifies the profile again on a new lease and stale-start recovery', async () => {
            const db = t.db;
            const sesId = `ses_${ids.ulid()}`;
            await db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, template, actor_id, created_at, updated_at)
                VALUES ($1, $2, 'browser', 'ended', 1024, 700, 900, 300, 'd', 'kept-browser', $3, 1, 1)`, [sesId, `user:${subject}`, actorId]);
            const row = await sessions.get(sesId);
            const key = [`user:${subject}`, actorId];
            const saved = await db.value('SELECT sealed FROM run_actor_profiles WHERE owner = $1 AND actor_id = $2', key);
            assert.ok(saved, 'the prior test saved only fictional page data');
            const snap = await sessions.takeSnapshot(row);
            for (const recovering of [false, true]) {
                beforeLeaseReply = async () => {
                    // Change the local fake profile to an empty browser while placement is pending.
                    await db.query('UPDATE run_actor_profiles SET sealed = NULL WHERE owner = $1 AND actor_id = $2', key);
                    if (recovering) throw Object.assign(new Error('fixture: lease acknowledgement deferred to recovery'), { uncertain: true });
                };
                let pendingId;
                try {
                    const pending = await must('POST', `/sessions/${sesId}/snapshot/restore`, { token: owner.token, body: { snapshot_id: snap.id } }, 201);
                    pendingId = pending.id;
                    await sessions.tick();
                    if (recovering) {
                        assert.equal((await sessions.get(pendingId)).state, 'starting');
                        await db.query('UPDATE run_sessions SET updated_at = $2 WHERE id = $1', [pendingId, Date.now() - 61_000]);
                        await sessions.tick();
                    }
                    const checked = await sessions.get(pendingId);
                    assert.equal(checked.state, 'ended', 'a changed profile stops the restored desktop before it starts');
                    assert.equal(checked.end_reason, 'unplaceable');
                    assert.match(checked.end_detail, /sign-ins changed/);
                    assert.equal(checked.started_at, null);
                    assert.equal(checked.restore_profile_digest, null, 'the temporary pin is dropped with the terminal placement');
                    assert.equal(imports.has(pendingId), false, 'no changed profile was sent to the fixture desk');
                    assert.equal(desktops.has(checked.desk), false, 'the pending lease was released');
                } finally {
                    if (pendingId) await sessions.finish(await sessions.get(pendingId), 'ended');
                    await db.query('UPDATE run_actor_profiles SET sealed = $3 WHERE owner = $1 AND actor_id = $2', [...key, saved]);
                    beforeLeaseReply = null;
                }
            }
        });

        await check('another person gets 404 everywhere; a bogus snapshot id is a 404, not a guess', async () => {
            for (const [method, suffix] of [['GET', '/snapshot'], ['POST', '/snapshot'], ['POST', '/snapshot/restore']]) {
                const r = await call(method, `/sessions/${plain.id}${suffix}`, method === 'GET' ? { token: stranger.token } : { token: stranger.token, body: {} });
                assert.equal(r.status, 404, method + suffix + ': ' + r.text);
            }
            const bogus = await call('POST', `/sessions/${plain.id}/snapshot/restore`, { token: owner.token, body: { snapshot_id: 'snap_nope' } });
            assert.equal(bogus.status, 404, bogus.text);
            assert.equal(bogus.json.code, 'run.snapshot.not_found');
        });

        await check('restore carries the saved origin boundary and refuses a changed profile (FIX)', async () => {
            const db = t.db;
            const sesId = 'ses_01J8Z4M2Q0R7T9YV3K6N8P1W2A7';
            await db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, task_origins, created_at, updated_at)
                VALUES ($1, $2, 'browser', 'ended', 1024, 700, 900, 300, 'd', '["https://snap.example.test"]'::jsonb, 1, 1)`, [sesId, `user:${subject}`]);
            const row = await sessions.get(sesId);
            const snap = await sessions.takeSnapshot(row);
            const restored = await sessions.restoreSnapshot(row, snap.id);
            assert.deepStrictEqual(restored.row.task_origins, ['https://snap.example.test'], 'the origin boundary survives snapshot + restore');
            await must('POST', `/sessions/${restored.row.id}/end`, { token: owner.token, body: {} });

            // Profile moved on after capture: restore must refuse, never silently open the new sign-ins.
            const actorSes = 'ses_01J8Z4M2Q0R7T9YV3K6N8P1W2A8';
            await db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, template, actor_id, created_at, updated_at)
                VALUES ($1, $2, 'browser', 'ended', 1024, 700, 900, 300, 'd', 'kept-browser', $3, 1, 1)`, [actorSes, `user:${subject}`, actorId]);
            // The kept-session check above left a real sealed profile for this actor; capture its digest,
            // then change the stored sign-ins (here: corrupt the sealed blob, so the content no longer
            // matches what was captured).
            const actorRow = await sessions.get(actorSes);
            const actorSnap = await sessions.takeSnapshot(actorRow);
            assert.ok(actorSnap.captured.profile_updated_at, 'capture recorded the profile version: ' + JSON.stringify(actorSnap.captured));
            const sealed = await db.value('SELECT sealed FROM run_actor_profiles WHERE owner = $1 AND actor_id = $2', [`user:${subject}`, actorId]);
            try {
                await db.query('UPDATE run_actor_profiles SET sealed = $3 WHERE owner = $1 AND actor_id = $2', [`user:${subject}`, actorId, '!!!corrupted-sealed!!!']);
                await assert.rejects(sessions.restoreSnapshot(actorRow, actorSnap.id),
                    (e) => e.status === 409 && e.code === 'run.snapshot.profile_changed');
            } finally {
                await db.query('UPDATE run_actor_profiles SET sealed = $3 WHERE owner = $1 AND actor_id = $2', [`user:${subject}`, actorId, sealed]);
            }
        });

        await check('restore needs the create scope, not merely control of the old session (FIX)', async () => {
            const controlOnly = { token: t.network.signService({ sub: 'svc:restore-cap', cap: ['run.session.control'] }), headers: { 'X-OV-Subject': subject } };
            const r = await call('POST', `/sessions/${plain.id}/snapshot/restore`, { ...controlOnly, body: {} });
            assert.equal(r.status, 403, r.text);
            assert.equal(r.json.code, 'capability.denied');
        });

        await check('restore records the caller, not the original opener, in the session and events', async () => {
            const actorService = {
                token: t.network.signService({ sub: 'svc:actor', cap: ['run.session.create'] }),
                headers: { 'X-OV-Subject': subject },
            };
            const observed = [];
            for (const [opener, restorer, useId] of [[actorService, owner, true], [owner, actorService, false]]) {
                const old = await must('POST', '/sessions', { ...opener, body: { kind: 'browser' } }, 201);
                const { snapshot } = await must('POST', `/sessions/${old.id}/snapshot`, { ...owner, body: {} }, 201);
                await must('POST', `/sessions/${old.id}/end`, { ...owner, body: {} });
                const reopened = await must('POST', `/sessions/${old.id}/snapshot/restore`, {
                    ...restorer, body: useId ? { snapshot_id: snapshot.id } : {},
                }, 201);
                try {
                    await sessions.tick();
                    const current = await must('GET', `/sessions/${reopened.id}`, owner);
                    const began = (await t.outboxRows('run.session.started')).find((e) => e.payload.id === reopened.id);
                    assert.ok(began, 'the restored desk started');
                    const persistedVia = await t.db.value('SELECT via FROM run_sessions WHERE id = $1', [reopened.id]);
                    observed.push([old.via, reopened.via, current.via, began.payload.via, persistedVia]);
                } finally {
                    await must('POST', `/sessions/${reopened.id}/end`, { ...owner, body: {} });
                }
            }
            assert.deepStrictEqual(observed, [
                ['service:actor', null, null, null, null],
                [null, 'service:actor', 'service:actor', 'service:actor', 'service:actor'],
            ]);
        });

        await check('a legacy snapshot without a profile digest refuses instead of reopening blind (FIX round 2)', async () => {
            const db = t.db;
            // Legacy actor snapshot (no digest): unverifiable sign-ins must refuse, never reopen blind.
            const legacySes = 'ses_01J8Z4M2Q0R7T9YV3K6N8P1W2B0';
            await db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, template, actor_id, created_at, updated_at)
                VALUES ($1, $2, 'browser', 'ended', 1024, 700, 900, 300, 'd', 'kept-browser', $3, 1, 1)`, [legacySes, `user:${subject}`, actorId]);
            const legacyRow = await sessions.get(legacySes);
            const legacySnap = await sessions.takeSnapshot(legacyRow);
            await db.query('UPDATE run_session_snapshots SET profile_digest = NULL WHERE id = $1', [legacySnap.id]);
            await assert.rejects(sessions.restoreSnapshot(legacyRow, legacySnap.id),
                (e) => e.status === 409 && e.code === 'run.snapshot.profile_unverifiable');
        });

        await check('a capture that cannot read the saved sign-ins fails and stores nothing (FIX round 3)', async () => {
            const db = t.db;
            const failSes = `ses_${ids.ulid()}`;
            await db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, template, actor_id, created_at, updated_at)
                VALUES ($1, $2, 'browser', 'ended', 1024, 700, 900, 300, 'd', 'kept-browser', $3, 1, 1)`, [failSes, `user:${subject}`, actorId]);
            const key = [`user:${subject}`, actorId];
            const saved = await db.value('SELECT sealed FROM run_actor_profiles WHERE owner = $1 AND actor_id = $2', key);
            try {
                // Simulated profile-read failure: the sealed blob no longer opens.
                await db.query('UPDATE run_actor_profiles SET sealed = $3 WHERE owner = $1 AND actor_id = $2', [...key, '!!!unreadable!!!']);
                const failed = await call('POST', `/sessions/${failSes}/snapshot`, { token: owner.token, body: {} });
                assert.equal(failed.status, 503, failed.text);
                assert.equal(failed.json.code, 'run.snapshot.profile_unreadable');
                assert.equal(Number(await db.value('SELECT COUNT(*) FROM run_session_snapshots WHERE session_id = $1', [failSes])), 0, 'no unusable snapshot was stored');
                const none = await must('GET', `/sessions/${failSes}/snapshot`, { token: owner.token });
                assert.deepStrictEqual([none.snapshot, none.snapshots], [null, []]);
            } finally {
                await db.query('UPDATE run_actor_profiles SET sealed = $3 WHERE owner = $1 AND actor_id = $2', [...key, saved]);
            }
            // Once the profile reads again, a capture works and its restore opens a desk.
            const made = await must('POST', `/sessions/${failSes}/snapshot`, { token: owner.token, body: {} }, 201);
            assert.match(String(await db.value('SELECT profile_digest FROM run_session_snapshots WHERE id = $1', [made.snapshot.id])), /^[0-9a-f]{64}$/);
            const restored = await must('POST', `/sessions/${failSes}/snapshot/restore`, { token: owner.token, body: {} }, 201);
            await must('POST', `/sessions/${restored.id}/end`, { token: owner.token, body: {} });
        });

        await check('a supplied but invalid snapshot id is a 422 and opens no desk; only omission means latest (FIX round 3)', async () => {
            const db = t.db;
            const owned = `user:${subject}`;
            const countSessions = async () => Number(await db.value('SELECT COUNT(*) FROM run_sessions WHERE owner = $1', [owned]));
            const before = await countSessions();
            for (const snapshot_id of ['', false, 0, null, 1, true, [], {}]) {
                const r = await call('POST', `/sessions/${plain.id}/snapshot/restore`, { token: owner.token, body: { snapshot_id } });
                assert.equal(r.status, 422, JSON.stringify(snapshot_id) + ': ' + r.text);
                assert.equal(r.json.code, 'run.snapshot.id_invalid');
            }
            for (const snapshotId of ['', false, 0, null]) {
                await assert.rejects(sessions.restoreSnapshot(await sessions.get(plain.id), snapshotId),
                    (e) => e.status === 422 && e.code === 'run.snapshot.id_invalid');
            }
            assert.equal(await countSessions(), before, 'no billable desk was opened for an invalid id');
            const latest = await must('POST', `/sessions/${plain.id}/snapshot/restore`, { token: owner.token, body: {} }, 201);
            assert.equal(await countSessions(), before + 1);
            await must('POST', `/sessions/${latest.id}/end`, { token: owner.token, body: {} });
        });

        await check('a restored desktop carries no old price approval; only the person approves one, as on POST /sessions', async () => {
            const hour = '120000000';
            const desk = await must('POST', `/sessions?approved_hour_nano=${hour}`, { token: owner.token, body: { kind: 'desktop' } }, 201);
            assert.equal(String((await sessions.get(desk.id)).billing_max_hour_nano), hour);
            await must('POST', `/sessions/${desk.id}/snapshot`, { token: owner.token, body: {} }, 201);
            const svc = { token: t.network.signService({ sub: 'svc:actor', cap: ['run.session.create', 'run.session.control'] }), headers: { 'X-OV-Subject': subject } };
            const denied = await call('POST', `/sessions/${desk.id}/snapshot/restore?approved_hour_nano=${hour}`, { ...svc, body: {} });
            assert.equal(denied.status, 403, denied.text);
            assert.equal(denied.json.code, 'run.session.consent_person_only');
            const bad = await call('POST', `/sessions/${desk.id}/snapshot/restore?approved_hour_nano=a&approved_hour_nano=b`, { token: owner.token, body: {} });
            assert.equal(bad.status, 422, bad.text);
            const unapproved = await must('POST', `/sessions/${desk.id}/snapshot/restore`, { ...svc, body: {} }, 201);
            assert.equal((await sessions.get(unapproved.id)).billing_max_hour_nano, null, 'the old session\'s approval is not carried over');
            await must('POST', `/sessions/${unapproved.id}/end`, { token: owner.token, body: {} });
            const approved = await must('POST', `/sessions/${desk.id}/snapshot/restore?approved_hour_nano=${hour}`, { token: owner.token, body: {} }, 201);
            assert.equal(String((await sessions.get(approved.id)).billing_max_hour_nano), hour);
            for (const id of [desk.id, approved.id]) await must('POST', `/sessions/${id}/end`, { token: owner.token, body: {} });
        });

        await check('while Run drains, a restore is new work and answers 503 run.draining; capture and read carry on', async () => {
            // main #514 (server/drain.js): while the operator's flag file exists no new session is admitted. A restore opens
            // one, so it is refused the same way and writes nothing; taking and reading a snapshot open nothing and carry on.
            const flag = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'run-snapshot-drain-')), 'drain');
            const d = await boot({ appOpts: { desks }, env: { RUN_DRAIN_FILE: flag } });
            try {
                const tok = { token: d.network.signUser({ subject }) };
                const count = async () => Number(await d.db.value('SELECT COUNT(*) FROM run_sessions WHERE owner = $1', [`user:${subject}`]));
                const s = await d.call('POST', '/api/v1/sessions', { ...tok, body: { kind: 'browser' } });
                assert.equal(s.status, 201, s.text);
                fs.writeFileSync(flag, '');
                const taken = await d.call('POST', `/api/v1/sessions/${s.json.id}/snapshot`, { ...tok, body: {} });
                assert.equal(taken.status, 201, taken.text);
                const read = await d.call('GET', `/api/v1/sessions/${s.json.id}/snapshot`, tok);
                assert.equal(read.status, 200, read.text);
                assert.equal(read.json.snapshots.length, 1);
                const before = await count();
                const refused = await d.call('POST', `/api/v1/sessions/${s.json.id}/snapshot/restore`, { ...tok, body: {} });
                assert.equal(refused.status, 503, refused.text);
                assert.equal(refused.json.code, 'run.draining');
                assert.equal(refused.headers.get('retry-after'), '60');
                assert.equal(await count(), before, 'a refused restore writes no session');
                fs.rmSync(flag);
                const restored = await d.call('POST', `/api/v1/sessions/${s.json.id}/snapshot/restore`, { ...tok, body: {} });
                assert.equal(restored.status, 201, restored.text);
                assert.equal(await count(), before + 1);
            } finally {
                await d.close();
                fs.rmSync(path.dirname(flag), { recursive: true, force: true });
            }
        });

        await check('a restore names its captured machine, so a same-named twin of it is 409 run.session.machine_ambiguous', async () => {
            // main #535: a session that names a machine is refused when another of the person's machines has the same
            // name. A restore asks for the machine the snapshot captured, so it is held to the same rule and writes nothing.
            const twinOwner = ids.newId('user');
            const asked = ids.newId('device'), twin = ids.newId('device');
            const own = (id, name) => ({ machine_id: id, name, trust: 'user-owned', shared: false, online: true, free: 2 });
            hostsFor.set(twinOwner, (kind) => (kind === 'browser' ? [own(asked, 'Studio'), own(twin, ' studio ')] : []));
            const sesId = `ses_${ids.ulid()}`;
            await t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, machine_asked, created_at, updated_at)
                VALUES ($1, $2, 'browser', 'ended', 1024, 700, 900, 300, 'd', $3, 1, 1)`, [sesId, `user:${twinOwner}`, asked]);
            const snap = await sessions.takeSnapshot(await sessions.get(sesId));
            assert.equal(snap.machine_asked, asked, 'the snapshot keeps the machine the session asked for');
            const count = async () => Number(await t.db.value('SELECT COUNT(*) FROM run_sessions WHERE owner = $1', [`user:${twinOwner}`]));
            const before = await count();
            const r = await call('POST', `/sessions/${sesId}/snapshot/restore`, { ...as(twinOwner), body: { snapshot_id: snap.id } });
            assert.equal(r.status, 409, r.text);
            assert.equal(r.json.code, 'run.session.machine_ambiguous');
            assert.match(r.json.detail, /^Two of your machines are named "Studio"/);
            assert.equal(await count(), before, 'a refused restore writes no session');
        });

        await check('without the durable key an Actor snapshot stays unavailable; metadata needs no key', async () => {
            const off = await boot({ appOpts: { desks }, env: { RUN_STREAM_PRIVATE_KEY: '' } });
            try {
                const plain2 = await off.call('POST', '/api/v1/sessions', { token: off.network.signUser({ subject }), body: { kind: 'browser' } });
                assert.equal(plain2.status, 201, plain2.text);
                const got = await off.call('GET', `/api/v1/sessions/${plain2.json.id}/snapshot`, { token: off.network.signUser({ subject }) });
                assert.equal(got.status, 200, got.text);
                assert.equal(got.json.available, true, 'a plain session snapshot is metadata in Run\'s own database');
                const actorRow = { id: plain2.json.id, actor_id: actorId };
                assert.deepStrictEqual(await off.app.locals.sessions.snapshot(actorRow),
                    { available: false, message: 'Snapshots are not available on this machine.' });
                await assert.rejects(off.app.locals.sessions.takeSnapshot(actorRow), (e) => e.status === 503 && /not available/.test(e.message));
            } finally { await off.close(); }
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
