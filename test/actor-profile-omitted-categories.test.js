'use strict';

// A kept browser's saved copy across desk hosts, against Link's current wire contract: the browser command's
// profile_export carries cookies and site storage only (tab data stays on Link's owner-only local lane), and its
// profile_import refuses tab data or an explicitly partial copy. Desk hosts are mocks that follow that contract; the
// fixtures are inert strings. Run never sends tab data, keeps earlier data an export leaves out or cannot be trusted
// with, stays within the sealed copy's cap without losing the newer work, and shows every kept site to the owner.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { createProfiles } = require('../server/sessions/profiles');

(async () => {
    const subject = ids.newId('user');
    const owner = 'user:' + subject;
    const actor = (n) => `act_01JZ00000000000000000000${String(n).padStart(2, '0')}`;
    const host = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W3A';
    const desksOn = new Map();
    const imported = [];
    let exportAs = null; // (live) → what the next exports answer, for a host that answers something else
    const NOT_ON_THE_WIRE = ['session_origins', 'omitted_origins', 'pending_origins'];
    const desks = {
        enabled: true,
        async hosts() { return [{ machine_id: host, trust: 'user-owned', shared: false, online: true, free: 3, max_browser_desks: 3 }]; },
        async lease(machine, caller, body) { desksOn.set(body.desk, { cookies: [], origins: [] }); return { desk: body.desk, session: body.session }; },
        async get(machine, desk) { return desksOn.get(desk) || null; },
        async end(machine, desk) { return desksOn.delete(desk); },
        async act(machine, desk, caller, command) {
            const { action, profile, site } = command.value;
            const live = desksOn.get(desk);
            if (action === 'profile_import') {
                imported.push(structuredClone(profile));
                // Link's profile_import(owner_profile=False): tab data or a partial copy is refused before any write.
                if (NOT_ON_THE_WIRE.some(f => profile[f] !== undefined && (!Array.isArray(profile[f]) || profile[f].length))) {
                    return { result: 'nack', code: 'bad_value', reason: 'Saved browser storage is incomplete or requires the private transport' };
                }
                desksOn.set(desk, { cookies: structuredClone(profile.cookies), origins: structuredClone(profile.origins) });
                return { result: 'ack', data: { done: true } };
            }
            if (action === 'profile_sign_out') {
                live.cookies = live.cookies.filter(c => c.domain.replace(/^\./, '') !== site);
                live.origins = live.origins.filter(o => new URL(o.origin).hostname !== site);
                return { result: 'ack', data: { done: true } };
            }
            assert.equal(action, 'profile_export');
            // Link's profile_export(owner_profile=False) never includes tab data.
            return { result: 'ack', data: exportAs ? exportAs(structuredClone(live)) : structuredClone({ cookies: live.cookies, origins: live.origins }) };
        },
    };
    let now = Date.UTC(2026, 11, 22);
    const t = await boot({ appOpts: { desks, computeAdapters: {}, now: () => now } });
    const sessions = t.app.locals.sessions;
    const saved = createProfiles({ config: t.config, db: t.db, log: { warn() {} } });
    const ownerAuth = { token: t.network.signUser({ subject }) };
    async function open(who) {
        const { row } = await sessions.create(owner, 'service:actor', { kind: 'browser', machine: host }, { template: 'kept-browser', actor: who });
        await sessions.tick();
        const running = await sessions.get(row.id);
        assert.equal(running.state, 'running', `the computer opened (${running.end_detail || ''})`);
        return running;
    }
    const save = (row) => t.call('POST', '/api/v1/sessions/' + row.id + '/profile/save', ownerAuth);
    const close = async (row) => { exportAs = null; return sessions.finish(await sessions.get(row.id), 'ended'); };
    const cookie = (domain, value = 'fixture') => ({ name: 'login', value, domain, path: '/' });
    const store = (origin, value) => ({ origin, entries: [['note', value]] });

    try {
        await check('tab data is never sent to a computer or taken from its export', async () => {
            const a = actor(1);
            await saved.write(owner, a, { cookies: [cookie('.a.example')], origins: [], session_origins: [store('https://a.example', 'tab fixture')] });
            const row = await open(a);
            assert.deepEqual(imported.at(-1), { cookies: [cookie('.a.example')], origins: [] }, 'only the wire profile was offered');
            exportAs = (live) => ({ ...live, session_origins: [store('https://b.example', 'out-of-contract tab fixture')] });
            const r = await save(row);
            assert.equal(r.status, 200, r.text);
            assert.deepEqual((await saved.read(owner, a)).session_origins, [store('https://a.example', 'tab fixture')], 'nothing new was taken from the wire');
            await close(row);
        });

        await check('a missing, malformed or partial export, or an unreadable copy, keeps the earlier copy; a complete empty one clears it', async () => {
            const a = actor(2);
            const before = { cookies: [cookie('.a.example')], origins: [store('https://a.example', 'old a'), store('https://b.example', 'old b')] };
            await saved.write(owner, a, before);
            const row = await open(a);
            for (const answer of [null, { origins: [] }, { cookies: [{ name: 'login' }], origins: [] }, { cookies: [], origins: [store('file:///etc', 'x')] },
                { cookies: [], origins: [store('https://a.example', '1'), store('https://a.example', '2')] }, { cookies: [], origins: [], omitted_origins: 'https://a.example' }]) {
                exportAs = () => answer;
                const r = await save(row);
                assert.equal(r.status, 502, JSON.stringify(answer));
                assert.deepEqual(await saved.read(owner, a), before, 'unchanged after ' + JSON.stringify(answer));
            }

            exportAs = () => ({ cookies: [cookie('.a.example', 'new')], origins: [store('https://b.example', 'new b')], omitted_origins: ['https://a.example'] });
            const partial = await save(row);
            assert.equal(partial.status, 200, partial.text);
            assert.deepEqual(partial.json, { saved: true, complete: false, kept: [{ category: 'site storage', sites: ['a.example'] }], dropped: [] });
            assert.deepEqual((await saved.read(owner, a)).origins, [store('https://b.example', 'new b'), store('https://a.example', 'old a')]);

            const sealed = (await t.db.one('SELECT sealed FROM run_actor_profiles WHERE owner=$1 AND actor_id=$2', [owner, a])).sealed;
            const unreadable = Buffer.alloc(64, 7).toString('base64');
            await t.db.exec('UPDATE run_actor_profiles SET sealed=$3 WHERE owner=$1 AND actor_id=$2', [owner, a, unreadable]);
            exportAs = () => ({ cookies: [], origins: [] });
            const failed = await save(row);
            assert.equal(failed.status, 503, failed.text);
            assert.equal((await t.db.one('SELECT sealed FROM run_actor_profiles WHERE owner=$1 AND actor_id=$2', [owner, a])).sealed, unreadable, 'a copy that could not be read is not replaced');
            await t.db.exec('UPDATE run_actor_profiles SET sealed=$3 WHERE owner=$1 AND actor_id=$2', [owner, a, sealed]);

            const empty = await save(row);
            assert.deepEqual(empty.json, { saved: true, complete: true, kept: [], dropped: [] });
            assert.deepEqual(await saved.read(owner, a), { cookies: [], origins: [] }, 'a complete empty export clears the copy');
            await close(row);
        });

        await check('two revisions over the cap together keep the newer work and name what did not fit', async () => {
            const a = actor(3);
            const tab = [store('https://c.example', 't'.repeat(25000))];
            await saved.write(owner, a, { cookies: [], origins: [], session_origins: tab });
            const row = await open(a);
            const work = [store('https://c.example', 'w'.repeat(25000))];
            desksOn.get(row.desk).origins = structuredClone(work);
            now += 31_000;
            await sessions.tick();
            assert.deepEqual(await saved.read(owner, a), { cookies: [], origins: [], session_origins: tab }, 'the background refresh does not drop earlier data');
            const r = await save(row);
            assert.equal(r.status, 200, r.text);
            assert.deepEqual(r.json, { saved: true, complete: false, kept: [], dropped: [{ category: 'tab data', sites: ['c.example'] }] });
            assert.deepEqual(await saved.read(owner, a), { cookies: [], origins: work }, 'the newer work is saved');

            const more = [store('https://d.example', 'd'.repeat(25000))];
            exportAs = () => ({ cookies: [], origins: more, omitted_origins: ['https://c.example'] });
            const partial = await save(row);
            assert.deepEqual(partial.json, { saved: true, complete: false, kept: [], dropped: [{ category: 'site storage', sites: ['c.example'] }] });
            assert.deepEqual(await saved.read(owner, a), { cookies: [], origins: more });
            await close(row);
        });

        await check('a tab-data-only site is listed, removable and reported as kept', async () => {
            const a = actor(4);
            const tab = [store('https://t.example', 'tab fixture')];
            await saved.write(owner, a, { cookies: [cookie('.a.example')], origins: [], session_origins: tab });
            const kept = [{ category: 'tab data', sites: ['t.example'], restored: false }];
            const sites = await t.call('GET', '/api/v1/actor-profiles/' + a + '/sites', ownerAuth);
            assert.deepEqual(sites.json, { sites: ['a.example', 't.example'], kept });
            assert.deepEqual((await t.call('GET', '/api/v1/actor-profiles/' + actor(5) + '/sites', ownerAuth)).json, { sites: [] }, 'nothing crosses to another Actor');

            const row = await open(a);
            const r = await save(row);
            assert.deepEqual(r.json, { saved: true, complete: true, kept, dropped: [] });
            const ended = await sessions.finish(await sessions.get(row.id), 'ended', 'the owner closed it');
            assert.equal(ended.end_detail, 'the owner closed it. Tab data saved earlier for t.example is kept but not restored on this computer; sign out of the site to remove it.');

            const out = await t.call('DELETE', '/api/v1/actor-profiles/' + a + '/sites/t.example', ownerAuth);
            assert.equal(out.status, 200, out.text);
            assert.deepEqual(out.json, { sites: ['a.example'] });
            assert.deepEqual((await saved.read(owner, a)).session_origins, []);
        });
    } finally { await t.close(); }
})().then(done).catch(error => { console.error(error); process.exitCode = 1; });
