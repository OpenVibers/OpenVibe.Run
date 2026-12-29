'use strict';
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
(async () => {
    const machine = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
    const browsers = new Map();
    // Holds a desk's profile import open (between Run's read and its record of the reply) until the test releases it.
    let importGate = null;
    const desks = { enabled: true, hosts: async () => [{ machine_id: machine, trust: 'first-party', shared: true, online: true, free: 4, max_browser_desks: 4, profile_session_storage: true }],
        lease: async (_m, _s, b) => { browsers.set(b.desk, { cookies: [], origins: [] }); return { desk: b.desk }; },
        get: async (_m, d) => browsers.has(d) ? {} : null,
        end: async (_m, d) => browsers.delete(d),
        act: async (_m, d, _s, cmd) => {
            if (!browsers.has(d)) return null;
            const v = cmd.value;
            if (v.action === 'profile_import') browsers.set(d, structuredClone(v.profile));
            if (v.action === 'profile_import' && importGate) { const g = importGate; importGate = null; g.reached(); await g.released; }
            if (v.action === 'profile_sign_out') { const p = browsers.get(d); p.cookies = p.cookies.filter(c => { const h = c.domain.replace(/^\./, ''); return h !== v.site && !h.endsWith('.' + v.site); }); p.origins = p.origins.filter(o => new URL(o.origin).hostname !== v.site); if (Array.isArray(p.session_origins)) p.session_origins = p.session_origins.filter(o => new URL(o.origin).hostname !== v.site); }
            return { result: 'ack', data: v.action === 'profile_export' ? structuredClone(browsers.get(d)) : { done: true } };
        } };
    const t = await boot({ appOpts: { desks } });
    const owner = 'user:' + ids.newId('user'), actor = 'act_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
    let sessions = t.app.locals.sessions;
    try {
        await check('encrypted Actor profile survives a session and service restart; sign-out is site-specific', async () => {
            const start = async () => { const r = await sessions.create(owner, 'service:actor', { kind: 'browser' }, { template: 'kept-browser', actor }); await sessions.tick(); return sessions.get(r.row.id); };
            const one = await start(); assert.equal(one.state, 'running');
            await sessions.grantControl(one,{kind:'ai',subject:'svc_actor'});
            await sessions.takeControl(await sessions.get(one.id));
            const history=await sessions.timeline(one);
            assert.equal(history.actions[0].action,'owner_take_back');
            assert.equal(history.actions[0].actor.kind,'person');
            await assert.rejects(() => sessions.create(owner, 'service:actor', { kind: 'browser' }, { template: 'kept-browser', actor }), e => e.status === 409);
            browsers.set(one.desk, { cookies: [{ name: 'login', value: 'synthetic-signin-a', domain: '.a.example', path: '/' }, { name: 'login', value: 'synthetic-signin-b', domain: 'b.example', path: '/' }, { name: 'sso', value: 'synthetic-signin-c', domain: 'accounts.a.example', path: '/' }], origins: [{ origin: 'https://a.example', entries: [['theme', 'dark']] }], session_origins: [{ origin: 'https://a.example', entries: [['tab', 'open']] }, { origin: 'https://only-session.example', entries: [['tab', 'b']] }] });
            await sessions.finish(one, 'ended');
            const stored = await t.db.one('SELECT sealed FROM run_actor_profiles WHERE owner=$1', [owner]);
            assert.ok(!stored.sealed.includes('synthetic-signin') && !stored.sealed.includes('a.example'));
            sessions = require('../server/sessions/service').createSessions({ config: t.config, db: t.db, desks, outbox: t.outbox, log: { warn() {} } });
            const two = await start();
            assert.equal(browsers.get(two.desk).cookies.length, 3);
            assert.deepEqual(browsers.get(two.desk).session_origins, [{ origin: 'https://a.example', entries: [['tab', 'open']] }, { origin: 'https://only-session.example', entries: [['tab', 'b']] }], 'session storage survives the restart too');
            assert.deepEqual((await sessions.profileSites(owner, actor)).sites.sort(), ['a.example', 'accounts.a.example', 'b.example', 'only-session.example']);
            assert.deepEqual(await sessions.profileSites('user:' + ids.newId('user'), actor), { sites: [] });
            await sessions.signOut(owner, actor, 'a.example');
            assert.deepEqual(browsers.get(two.desk).cookies.map(c => c.domain), ['b.example'], 'signing out of a.example also signs out of accounts.a.example');
            assert.deepEqual(browsers.get(two.desk).origins, []);
            await sessions.finish(two, 'ended');
            const three = await start();
            assert.deepEqual(browsers.get(three.desk).cookies.map(c => c.domain), ['b.example']);
            assert.deepEqual(browsers.get(three.desk).session_origins, [{ origin: 'https://only-session.example', entries: [['tab', 'b']] }],
                'saved-profile removal drops the signed-out site\'s session state and keeps unrelated sites\'');
            await sessions.finish(three, 'ended');
            // A 48 KB session draft must not block the cookie/local save: those are retained, session omitted.
            const four = await start();
            browsers.set(four.desk, { cookies: [{ name: 'login', value: 'synthetic-signin-a', domain: '.a.example', path: '/' }], origins: [{ origin: 'https://a.example', entries: [['theme', 'dark']] }], session_origins: [{ origin: 'https://a.example', entries: [['draft', 'x'.repeat(48000)]] }] });
            await sessions.finish(four, 'ended');
            const five = await start();
            // Raw profile data never travels in an ordinary controller reply: profile operations are internal-only.
            let blocked = null;
            try { await sessions.act(five, { kind: 'browser', value: { action: 'profile_export' } }); } catch (e) { blocked = e; }
            assert.ok(blocked && blocked.status === 403, `act(profile_export) refused as internal-only (got ${blocked && blocked.status})`);
            assert.deepEqual(browsers.get(five.desk).cookies.map(c => c.domain), ['.a.example'], 'cookies retained despite the oversize session draft');
            assert.deepEqual(browsers.get(five.desk).origins, [{ origin: 'https://a.example', entries: [['theme', 'dark']] }], 'local storage retained');
            assert.deepEqual(browsers.get(five.desk).session_origins, [], 'the oversize session draft was omitted, not fatal');
            await sessions.finish(five, 'ended');
            // Empty per-origin session metadata alone can bust the budget: omitted, cookies retained, reopened clean.
            const six = await start();
            browsers.set(six.desk, { cookies: [{ name: 'login', value: 'x'.repeat(45500), domain: '.a.example', path: '/' }], origins: [{ origin: 'https://a.example', entries: [['theme', 'dark']] }], session_origins: Array.from({ length: 60 }, (_, i) => ({ origin: `https://s${i}.example`, entries: [] })) });
            await sessions.finish(six, 'ended');
            const seven = await start();
            assert.strictEqual(browsers.get(seven.desk).cookies[0] && browsers.get(seven.desk).cookies[0].value, 'x'.repeat(45500), 'cookies retained when only empty session metadata busts the budget');
            assert.deepEqual(browsers.get(seven.desk).session_origins, [], 'the empty session metadata was omitted');
            await sessions.finish(seven, 'ended');
            // The omission report itself can be the last straw: dropped after session storage, final form fits.
            const eight = await start();
            browsers.set(eight.desk, { cookies: [{ name: 'login', value: 'y'.repeat(45500), domain: '.a.example', path: '/' }], origins: [], session_origins: [{ origin: 'https://a.example', entries: [['t', 'x']] }], omitted_origins: Array.from({ length: 80 }, (_, i) => `https://omitted-${i}.example`) });
            await sessions.finish(eight, 'ended');
            const nine = await start();
            assert.strictEqual(browsers.get(nine.desk).cookies[0] && browsers.get(nine.desk).cookies[0].value, 'y'.repeat(45500), 'cookies retained at the limit after both trims');
            assert.deepEqual(browsers.get(nine.desk).session_origins, []);
            assert.strictEqual(browsers.get(nine.desk).omitted_origins, undefined, 'the omission report was dropped to fit the final budget');
            await sessions.finish(nine, 'ended');
        });
        await check("an erased person's sign-ins are never saved again: not by a save that read their session before, nor by their still-valid sign-in", async () => {
            const ada = 'user:' + ids.newId('user');
            const r = await sessions.create(ada, 'service:actor', { kind: 'browser' }, { template: 'kept-browser', actor });
            await sessions.tick();
            const running = await sessions.get(r.row.id);
            assert.equal(running.state, 'running', 'set-up: her browser runs');
            browsers.set(running.desk, { cookies: [{ name: 'login', value: 'synthetic-signin-ada', domain: 'ada.example', path: '/' }], origins: [] });
            const rows = () => t.db.value('SELECT count(*)::int FROM run_actor_profiles WHERE owner = $1', [ada]).then(Number);
            const { events, stream, outbox } = t.app.locals;
            const erasure = require('../server/account-data').create({ db: t.db, log: { log() {}, warn() {}, error() {} }, events, stream, outbox });
            // The renewal lane read her running session; her account is erased before its save runs.
            const stale = { ...running };
            await erasure.erase([ada.slice(5)]);
            assert.equal(await rows(), 0, 'set-up: the erasure left nothing');
            await sessions.saveProfile(stale).catch((e) => assert.equal(e.code, 'run.session.account_deleted'));
            assert.equal(await rows(), 0, 'the late save writes no row for her, not even an empty one');
            // A sign-out with her sign-in, which Run still takes for up to an hour, writes nothing either.
            await assert.rejects(() => sessions.signOut(ada, actor, 'ada.example'), (e) => e.status === 403 && e.code === 'run.session.account_deleted');
            assert.deepEqual(await sessions.profileSites(ada, actor), { sites: [] }, 'her saved sites are gone');
            assert.equal(await rows(), 0, 'no row names her after the erasure');
            // A save that held its lock before the erasure took its own: what it wrote goes with the erasure.
            const bo = 'user:' + ids.newId('user');
            const his = await sessions.create(bo, 'service:actor', { kind: 'browser' }, { template: 'kept-browser', actor });
            await sessions.tick();
            const hisRow = await sessions.get(his.row.id);
            browsers.set(hisRow.desk, { cookies: [{ name: 'login', value: 'synthetic-signin-bo', domain: 'bo.example', path: '/' }], origins: [] });
            await sessions.saveProfile(hisRow);
            assert.equal(Number(await t.db.value('SELECT count(*)::int FROM run_actor_profiles WHERE owner = $1 AND sealed IS NOT NULL', [bo])), 1, 'set-up: his save committed');
            const counts = await erasure.erase([bo.slice(5)]);
            assert.ok(counts.erased.run_actor_profiles >= 1, JSON.stringify(counts));
            assert.equal(Number(await t.db.value('SELECT count(*)::int FROM run_actor_profiles WHERE owner = $1', [bo])), 0, 'his sign-ins left with him');
        });
        await check("a restore that answers after its person's account was erased records nothing for them, not even what it held", async () => {
            const cy = 'user:' + ids.newId('user');
            const rows = () => t.db.value('SELECT count(*)::int FROM run_actor_profiles WHERE owner = $1', [cy]).then(Number);
            const first = await sessions.create(cy, 'service:actor', { kind: 'browser' }, { template: 'kept-browser', actor });
            await sessions.tick();
            const one = await sessions.get(first.row.id);
            browsers.set(one.desk, { cookies: [{ name: 'login', value: 'synthetic-signin-cy', domain: 'cy.example', path: '/' }], origins: [{ origin: 'https://cy.example', entries: [['k', 'v']] }] });
            await sessions.finish(one, 'ended');
            assert.equal(await rows(), 1, 'set-up: her sign-ins are saved');
            const { events, stream, outbox } = t.app.locals;
            const erasure = require('../server/account-data').create({ db: t.db, log: { log() {}, warn() {}, error() {} }, events, stream, outbox });
            // Her next desk is importing the saved copy when her account is erased: the import's answer comes after.
            let release;
            const atImport = new Promise((reached) => { importGate = { reached, released: new Promise((r) => { release = r; }) }; });
            const second = await sessions.create(cy, 'service:actor', { kind: 'browser' }, { template: 'kept-browser', actor });
            const ticking = sessions.tick();
            await atImport;
            await erasure.erase([cy.slice(5)]);
            assert.equal(await rows(), 0, 'set-up: the erasure left nothing');
            release();
            await ticking;
            assert.equal(await rows(), 0, 'no row names her after the erasure: the restore\'s held sites are not written');
            assert.notEqual((await sessions.get(second.row.id)).state, 'running', 'her desk does not open');
        });
    } finally { await t.close(); }
})().then(done).catch(e => { console.error(e); process.exit(1); });
