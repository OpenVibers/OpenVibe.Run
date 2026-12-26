'use strict';
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
(async () => {
    const machine = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
    const browsers = new Map();
    const desks = { enabled: true, hosts: async () => [{ machine_id: machine, trust: 'first-party', shared: true, online: true, free: 4, max_browser_desks: 4, profile_session_storage: true }],
        lease: async (_m, _s, b) => { browsers.set(b.desk, { cookies: [], origins: [] }); return { desk: b.desk }; },
        get: async (_m, d) => browsers.has(d) ? {} : null,
        end: async (_m, d) => browsers.delete(d),
        act: async (_m, d, _s, cmd) => {
            if (!browsers.has(d)) return null;
            const v = cmd.value;
            if (v.action === 'profile_import') browsers.set(d, structuredClone(v.profile));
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
    } finally { await t.close(); }
})().then(done).catch(e => { console.error(e); process.exit(1); });
