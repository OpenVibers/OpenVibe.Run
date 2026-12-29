'use strict';
// Saved sign-ins (kept browsers): what a restore did not confirm is reported and its last good copy kept; raw
// session storage reaches only trusted, profile-capable hosts, whichever way the desk was placed; and an empty
// session field never blocks a cookie/local core that fits the 47,000-byte budget on its own.
// Desk hosts, Bot and the broker are mocks; the sessions service, profiles and the database are the real ones.
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { createSessions } = require('../server/sessions/service');
const { createProfiles } = require('../server/sessions/profiles');

const TRUSTED = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2A';
const PLAIN = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2B';
const COMMUNITY = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C';
const PARTNER = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2D';
const HOSTS = {
    [TRUSTED]: { trust: 'first-party', profile_session_storage: true },
    [PLAIN]: { trust: 'first-party' },
    [COMMUNITY]: { trust: 'community', shared: true, profile_session_storage: true },
    [PARTNER]: { trust: 'partner', profile_session_storage: true },
};
const SAVED = {
    cookies: [{ name: 'login', value: 'synthetic-signin-a', domain: '.a.example', path: '/' }],
    origins: [{ origin: 'https://a.example', entries: [['theme', 'dark']] }, { origin: 'https://b.example', entries: [['k', 'saved']] }],
    session_origins: [{ origin: 'https://a.example', entries: [['tab', 'open']] }, { origin: 'https://b.example', entries: [['draft', 'kept']] }],
};
const clone = (v) => structuredClone(v);
const withoutSite = (p, origin) => ({ ...p, origins: p.origins.filter(o => o.origin !== origin),
    ...(Array.isArray(p.session_origins) ? { session_origins: p.session_origins.filter(o => o.origin !== origin) } : {}) });
const coreOf = (p) => ({ cookies: p.cookies, origins: p.origins });

(async () => {
    let clock = Date.UTC(2026, 11, 21);
    const now = () => clock;
    const browsers = new Map();
    const imports = [];
    let offered = [TRUSTED];
    let onImport = (profile) => ({ browser: clone(profile), reply: { done: true } });
    let leaseUncertain = false;
    const desks = {
        enabled: true,
        hosts: async () => offered.map(machine_id => ({ machine_id, online: true, free: 4, max_browser_desks: 4, shared: true, ...HOSTS[machine_id] })),
        lease: async (machine, _s, b) => {
            browsers.set(b.desk, { machine, session: b.session, profile: { cookies: [], origins: [] } });
            if (leaseUncertain) throw Object.assign(new Error('the reply was lost'), { uncertain: true });
            return { desk: b.desk, session: b.session };
        },
        get: async (_m, d) => (browsers.has(d) ? { session: browsers.get(d).session } : null),
        end: async (_m, d) => browsers.delete(d),
        act: async (machine, d, _s, cmd) => {
            const desk = browsers.get(d);
            if (!desk) return null;
            const v = cmd.value;
            if (v.action === 'profile_import') {
                imports.push({ machine, profile: clone(v.profile) });
                const { browser, reply } = onImport(clone(v.profile), machine);
                desk.profile = browser;
                return { result: 'ack', data: reply };
            }
            if (v.action === 'profile_export') return { result: 'ack', data: clone(desk.profile) };
            return { result: 'ack', data: { done: true } };
        },
    };
    const t = await boot({ appOpts: { desks, now } });
    const owner = 'user:' + ids.newId('user');
    const log = { warn() {}, info() {}, error() {} };
    const profiles = createProfiles({ config: t.config, db: t.db, now, log });
    let picked = null;
    const broker = {
        available: async (hosts) => hosts,
        decide: async () => ({ selected: picked, reasons: ['pool'], hourly: 0, currency: 'USD' }),
        poolConfig: async () => ({}),
    };
    const sessions = createSessions({ config: t.config, db: t.db, desks, outbox: t.outbox, now, log, broker,
        choices: { allowsCommunity: async () => true } });
    let n = 0;
    const nextActor = () => `act_01J8Z4M2Q0R7T9YV3K6N8P1W${String(++n).padStart(2, '0')}`;
    async function start(actor, compute = {}) {
        const r = await sessions.create(owner, 'service:actor', { kind: 'browser' }, { template: 'kept-browser', actor, ...compute });
        await sessions.tick();
        return sessions.get(r.row.id);
    }
    const browserOf = (row) => browsers.get(row.desk).profile;
    async function refresh() { clock += 31_000; await sessions.tick(); }

    try {
        await check('an empty session field is omitted when a 46,980–47,000-byte cookie/local core fits on its own', async () => {
            const base = Buffer.byteLength(JSON.stringify({ cookies: [{ name: 'login', value: '', domain: '.a.example', path: '/' }], origins: [] }));
            for (const size of [46979, 46980, 46990, 47000]) {
                const actor = nextActor();
                const core = { cookies: [{ name: 'login', value: 'z'.repeat(size - base), domain: '.a.example', path: '/' }], origins: [] };
                assert.equal(Buffer.byteLength(JSON.stringify(core)), size);
                const one = await start(actor);
                assert.equal(one.state, 'running');
                browsers.get(one.desk).profile = { ...clone(core), session_origins: [] };
                const ended = await sessions.finish(one, 'ended');
                assert.equal(ended.end_detail, null, `${size}: the save succeeded`);
                const stored = await profiles.read(owner, actor);
                assert.deepEqual(stored.cookies, core.cookies, `${size}: the cookie/local core was saved`);
                if (size + Buffer.byteLength(',"session_origins":[]') <= 47000) assert.deepEqual(stored.session_origins, [], `${size}: an empty field that fits stays`);
                else assert.equal(Object.hasOwn(stored, 'session_origins'), false, `${size}: the empty session field was omitted`);
                // Reopened, the saved core restores (the field is absent, not an invented empty set).
                const two = await start(actor);
                assert.deepEqual(imports.at(-1).profile.cookies, core.cookies);
                await sessions.finish(two, 'ended');
            }
        });

        const fixtures = [
            {
                name: 'pending', machine: TRUSTED,
                onImport: (p) => ({ browser: withoutSite(p, 'https://b.example'), reply: { done: false, pending_origins: ['https://b.example'] } }),
                note: /1 saved site restore when first opened; their saved copies are kept unchanged/, held: ['https://b.example'],
            },
            {
                name: 'omitted', machine: TRUSTED,
                onImport: (p) => ({ browser: withoutSite(p, 'https://b.example'), reply: { done: false, omitted_origins: ['https://b.example'] } }),
                note: /1 saved site could not be restored; their saved copies are kept unchanged/, held: ['https://b.example'],
            },
            {
                name: 'legacy (unconfirmed reply)', machine: TRUSTED,
                onImport: (p) => ({ browser: coreOf(p), reply: {} }),
                note: /did not confirm restoring the saved sign-ins/, held: ['https://a.example', 'https://b.example'],
            },
            {
                name: 'unsupported host', machine: PLAIN,
                onImport: (p) => ({ browser: coreOf(p), reply: { done: true } }),
                note: /Saved session storage was not sent: this computer cannot restore it safely/, held: [],
            },
        ];
        for (const f of fixtures) {
            await check(`a ${f.name} restore is reported and the last good snapshot survives refresh and end`, async () => {
                const actor = nextActor();
                await profiles.write(owner, actor, clone(SAVED));
                offered = [f.machine];
                onImport = f.onImport;
                const one = await start(actor);
                assert.equal(one.state, 'running');
                assert.ok(one.reasons.some(r => f.note.test(r)), `${f.name}: reported (${JSON.stringify(one.reasons)})`);
                const live = browserOf(one);
                // The person works in the restored browser: a confirmed site's change is saved.
                const a = live.origins.find(o => o.origin === 'https://a.example');
                if (a) a.entries = [['theme', 'light']];
                await refresh();
                const verify = async (when) => {
                    const stored = await profiles.read(owner, actor);
                    for (const name of ['origins', 'session_origins']) for (const site of ['https://b.example', ...f.held]) {
                        assert.deepEqual(stored[name].filter(o => o.origin === site), SAVED[name].filter(o => o.origin === site), `${f.name} ${when}: ${name} ${site} kept`);
                    }
                    if (f.name !== 'unsupported host') assert.deepEqual(stored.session_origins.map(o => o.origin).sort(), ['https://a.example', 'https://b.example'], `${f.name} ${when}: no session data erased`);
                    else assert.deepEqual(stored.session_origins, SAVED.session_origins, `${f.name} ${when}: session storage kept whole`);
                    const theme = stored.origins.find(o => o.origin === 'https://a.example').entries;
                    assert.deepEqual(theme, f.held.includes('https://a.example') ? [['theme', 'dark']] : [['theme', 'light']], `${f.name} ${when}: confirmed sites save, held sites keep their copy`);
                };
                await verify('after refresh');
                await sessions.finish(await sessions.get(one.id), 'ended');
                await verify('after end');
                onImport = (p) => ({ browser: clone(p), reply: { done: true } });
                offered = [TRUSTED];
            });
        }

        await check('raw session storage stays on trusted, profile-capable hosts in ordinary, pooled and recovery placement', async () => {
            const untrustedExport = (p) => ({ browser: { ...coreOf(p), session_origins: [{ origin: 'https://a.example', entries: [['from', 'untrusted host']] }] }, reply: { done: true } });
            const routes = [
                { name: 'ordinary on a community host', machine: COMMUNITY, open: (actor) => { offered = [COMMUNITY]; return start(actor); } },
                { name: 'pooled on a partner host', machine: PARTNER, open: (actor) => { offered = [PARTNER, TRUSTED]; picked = PARTNER; return start(actor, { pool: 'p' }); } },
                {
                    name: 'recovered on a community host', machine: COMMUNITY,
                    open: async (actor) => {
                        offered = [COMMUNITY]; leaseUncertain = true;
                        const r = await sessions.create(owner, 'service:actor', { kind: 'browser' }, { template: 'kept-browser', actor });
                        await sessions.tick();
                        assert.equal((await sessions.get(r.row.id)).state, 'starting', 'the lease reply was lost');
                        leaseUncertain = false;
                        clock += 61_000;
                        await sessions.tick();
                        return sessions.get(r.row.id);
                    },
                },
            ];
            for (const route of routes) {
                const actor = nextActor();
                await profiles.write(owner, actor, clone(SAVED));
                onImport = untrustedExport;
                clock += 6_000; // past the 5 s desk-host cache, so this route's host list is read
                const before = imports.length;
                const one = await route.open(actor);
                assert.equal(one.state, 'running', route.name);
                assert.equal(one.machine, route.machine, route.name);
                const sent = imports.slice(before);
                assert.equal(sent.length, 1, `${route.name}: one restore`);
                assert.deepEqual(sent[0].profile, coreOf(SAVED), `${route.name}: only the cookie/local core was sent`);
                assert.ok(one.reasons.some(r => /Saved session storage was not sent/.test(r)), `${route.name}: reported`);
                await sessions.finish(one, 'ended');
                assert.deepEqual((await profiles.read(owner, actor)).session_origins, SAVED.session_origins, `${route.name}: the untrusted host's session storage was not saved over the last good copy`);
            }
            // The positive control: a trusted, capable host gets the whole saved copy.
            const actor = nextActor();
            await profiles.write(owner, actor, clone(SAVED));
            offered = [TRUSTED]; picked = null; clock += 6_000;
            onImport = (p) => ({ browser: clone(p), reply: { done: true } });
            const ok = await start(actor);
            assert.deepEqual(imports.at(-1).profile, SAVED);
            assert.deepEqual(ok.reasons.filter(r => /saved/i.test(r)), [], 'a confirmed restore reports nothing');
            await sessions.finish(ok, 'ended');
        });

        await check('a snapshot restore imports the one copy it checked, still reports a partial restore, and refuses a changed copy', async () => {
            // main's rule (snapshots): one read, checked against the snapshot's digest, is exactly what is imported.
            // This PR's restore is fitted to it: that same copy, cut to its core on a host that cannot hold session storage.
            const digestOf = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex');
            const actor = nextActor();
            await profiles.write(owner, actor, clone(SAVED));
            const digest = digestOf(await profiles.read(owner, actor));
            offered = [PLAIN]; picked = null; clock += 6_000;
            onImport = (p) => ({ browser: coreOf(p), reply: { done: true } });
            const before = imports.length;
            const one = await start(actor, { restoreProfileDigest: digest });
            assert.equal(one.state, 'running');
            assert.deepEqual(imports.slice(before).map(i => i.profile), [coreOf(SAVED)], 'the checked copy, cut to its core, imported once');
            assert.ok(one.reasons.some(r => /Saved session storage was not sent/.test(r)), `reported (${JSON.stringify(one.reasons)})`);
            assert.equal((await t.db.one('SELECT restore_profile_digest FROM run_sessions WHERE id=$1', [one.id])).restore_profile_digest, null, 'the digest is spent once running');
            await sessions.finish(one, 'ended');
            assert.deepEqual((await profiles.read(owner, actor)).session_origins, SAVED.session_origins, 'the last good session storage kept');

            const changed = { ...clone(SAVED), cookies: [{ name: 'login', value: 'synthetic-signin-b', domain: '.a.example', path: '/' }] };
            await profiles.write(owner, actor, changed);
            clock += 6_000;
            const at = imports.length;
            const two = await start(actor, { restoreProfileDigest: digest });
            assert.equal(two.state, 'ended');
            assert.equal(two.end_reason, 'unplaceable');
            assert.equal(imports.length, at, 'a changed copy is never imported');
            offered = [TRUSTED];
            onImport = (p) => ({ browser: clone(p), reply: { done: true } });
        });
    } finally { await t.close(); }
})().then(done).catch(e => { console.error(e); process.exit(1); });
