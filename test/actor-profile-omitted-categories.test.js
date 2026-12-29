'use strict';

// A kept browser's saved copy across desk hosts. The plain host follows Link's browser-command contract: profile_export
// carries cookies and site storage only, and profile_import refuses tab data or an explicitly partial copy. The capable
// host is a trusted one that says it restores tab data (profile_session_storage), as main's restore rule requires.
// Desk hosts are mocks; the fixtures are inert strings. Run sends tab data only to the capable host and takes it back
// only from there, keeps earlier data an export leaves out or cannot be trusted with, stays within the sealed copy's
// cap without losing the newer work, and shows every kept site to the owner.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { createProfiles } = require('../server/sessions/profiles');
const { newSessionId } = require('../server/sessions/store');

(async () => {
    const subject = ids.newId('user');
    const owner = 'user:' + subject;
    const actor = (n) => `act_01JZ00000000000000000000${String(n).padStart(2, '0')}`;
    const host = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W3A';
    const capable = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W3B';
    const desksOn = new Map();
    const imported = [];
    const reached = []; // every browser action that reached a desk
    let exportAs = null; // (live) → what the next exports answer, for a host that answers something else
    const NOT_ON_THE_WIRE = ['session_origins', 'omitted_origins', 'pending_origins'];
    const desks = {
        enabled: true,
        async hosts() {
            return [{ machine_id: host, trust: 'user-owned', shared: false, online: true, free: 3, max_browser_desks: 3 },
                { machine_id: capable, trust: 'user-owned', shared: false, online: true, free: 3, max_browser_desks: 3, profile_session_storage: true }];
        },
        async lease(machine, caller, body) { desksOn.set(body.desk, { cookies: [], origins: [] }); return { desk: body.desk, session: body.session }; },
        async get(machine, desk) { return desksOn.get(desk) || null; },
        async end(machine, desk) { return desksOn.delete(desk); },
        async act(machine, desk, caller, command) {
            const { action, profile, site } = command.value;
            const live = desksOn.get(desk);
            reached.push(action);
            if (action === 'profile_import') {
                imported.push(structuredClone(profile));
                if (machine === capable) { desksOn.set(desk, structuredClone(profile)); return { result: 'ack', data: { done: true } }; }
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
                if (Array.isArray(live.session_origins)) live.session_origins = live.session_origins.filter(o => new URL(o.origin).hostname !== site);
                return { result: 'ack', data: { done: true } };
            }
            assert.equal(action, 'profile_export');
            // Link's profile_export(owner_profile=False) never includes tab data; the capable host exports its own.
            const plain = machine === capable ? { cookies: live.cookies, origins: live.origins, session_origins: live.session_origins || [] } : { cookies: live.cookies, origins: live.origins };
            return { result: 'ack', data: exportAs ? exportAs(structuredClone(live)) : structuredClone(plain) };
        },
    };
    let now = Date.UTC(2026, 11, 22);
    const t = await boot({ appOpts: { desks, computeAdapters: {}, now: () => now } });
    const sessions = t.app.locals.sessions;
    const saved = createProfiles({ config: t.config, db: t.db, log: { warn() {} } });
    const ownerAuth = { token: t.network.signUser({ subject }) };
    async function open(who, machine = host) {
        exportAs = null;
        const { row } = await sessions.create(owner, 'service:actor', { kind: 'browser', machine }, { template: 'kept-browser', actor: who });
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
        await check('tab data is never sent to a computer', async () => {
            const a = actor(1);
            await saved.write(owner, a, { cookies: [cookie('.a.example')], origins: [], session_origins: [store('https://a.example', 'tab fixture')] });
            const row = await open(a);
            assert.deepEqual(imported.at(-1), { cookies: [cookie('.a.example')], origins: [] }, 'only the wire profile was offered');
            await close(row);
        });

        await check('tab data is never taken from a computer not trusted with it, and the earlier tab data is kept', async () => {
            const a = actor(14);
            await saved.write(owner, a, { cookies: [cookie('.a.example')], origins: [] });
            const row = await open(a); // opened without tab data, so this check does not depend on what is offered on open
            await saved.write(owner, a, { cookies: [cookie('.a.example')], origins: [], session_origins: [store('https://a.example', 'tab fixture')] });
            // main's rule (profiles.write): tab data from a computer whose restore was not given it is not saved; the
            // cookie/site storage save still goes in, and the earlier tab data stays.
            exportAs = (live) => ({ ...live, session_origins: [store('https://b.example', 'out-of-contract tab fixture')] });
            const r = await save(row);
            assert.equal(r.status, 200, r.text);
            assert.deepEqual(r.json.kept, [{ category: 'tab data', sites: ['a.example'], restored: false }]);
            assert.deepEqual((await saved.read(owner, a)).session_origins, [store('https://a.example', 'tab fixture')], 'nothing new was taken from the wire');
            exportAs = null;
            const fine = await save(row);
            assert.equal(fine.status, 200, fine.text);
            assert.deepEqual((await saved.read(owner, a)).session_origins, [store('https://a.example', 'tab fixture')], 'the earlier tab data is kept');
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
            assert.deepEqual(await saved.read(owner, a), { cookies: [], origins: work, session_origins: [] }, 'the newer work is saved, the earlier tab data emptied (profiles.write)');

            const more = [store('https://d.example', 'd'.repeat(25000))];
            exportAs = () => ({ cookies: [], origins: more, omitted_origins: ['https://c.example'] });
            const partial = await save(row);
            assert.deepEqual(partial.json, { saved: true, complete: false, kept: [], dropped: [{ category: 'site storage', sites: ['c.example'] }] });
            assert.deepEqual(await saved.read(owner, a), { cookies: [], origins: more, session_origins: [] });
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
            assert.equal(ended.end_detail, 'the owner closed it. Tab data saved earlier is kept but not restored on this computer; sign out of its site to remove it.');

            const out = await t.call('DELETE', '/api/v1/actor-profiles/' + a + '/sites/t.example', ownerAuth);
            assert.equal(out.status, 200, out.text);
            assert.deepEqual(out.json, { sites: ['a.example'] });
            assert.deepEqual((await saved.read(owner, a)).session_origins, []);
        });

        await check('reading the sites at the cap keeps the saved tab data and says the latest changes are not saved', async () => {
            const a = actor(6);
            const before = { cookies: [], origins: [], session_origins: [store('https://c.example', 't'.repeat(25000))] };
            await saved.write(owner, a, before);
            const row = await open(a);
            desksOn.get(row.desk).origins = [store('https://d.example', 'w'.repeat(25000))];
            const sites = await t.call('GET', '/api/v1/actor-profiles/' + a + '/sites', ownerAuth);
            assert.equal(sites.status, 200, sites.text);
            assert.deepEqual(sites.json, {
                sites: ['c.example'],
                kept: [{ category: 'tab data', sites: ['c.example'], restored: false }],
                unsaved: { reason: 'Saving now would drop earlier saved data; it is saved when the computer closes.', would_drop: [{ category: 'tab data', sites: ['c.example'] }] },
            });
            assert.deepEqual(await saved.read(owner, a), before, 'a read gives up nothing saved');
            await close(row);
        });

        await check('a confirmed sign-out whose refresh fails still removes the site from the saved copy and says so', async () => {
            const a = actor(7);
            await saved.write(owner, a, { cookies: [cookie('.a.example'), cookie('b.example')], origins: [store('https://a.example', 'a')], session_origins: [store('https://a.example', 'tab a')] });
            const row = await open(a);
            exportAs = () => null; // the computer signs out, then cannot export
            const out = await t.call('DELETE', '/api/v1/actor-profiles/' + a + '/sites/a.example', ownerAuth);
            assert.equal(out.status, 200, out.text);
            assert.deepEqual(out.json, { sites: ['b.example'], unsaved: { reason: 'This computer did not return its sign-ins in full; the earlier saved copy is kept.' } });
            assert.deepEqual(desksOn.get(row.desk).cookies, [cookie('b.example')], 'the computer signed out');
            assert.deepEqual(await saved.read(owner, a), { cookies: [cookie('b.example')], origins: [], session_origins: [] }, 'the saved copy no longer holds the site');

            // At the cap the refresh would give up earlier data: the sign-out still happens, nothing else is lost.
            await saved.write(owner, a, { cookies: [cookie('.a.example'), cookie('b.example')], origins: [], session_origins: [store('https://c.example', 't'.repeat(25000))] });
            exportAs = null;
            desksOn.get(row.desk).cookies = [cookie('.a.example'), cookie('b.example')];
            desksOn.get(row.desk).origins = [store('https://d.example', 'w'.repeat(25000))];
            const full = await t.call('DELETE', '/api/v1/actor-profiles/' + a + '/sites/a.example', ownerAuth);
            assert.equal(full.status, 200, full.text);
            assert.deepEqual(full.json.sites, ['b.example', 'c.example']);
            assert.deepEqual(full.json.unsaved.would_drop, [{ category: 'tab data', sites: ['c.example'] }]);
            assert.deepEqual(await saved.read(owner, a), { cookies: [cookie('b.example')], origins: [], session_origins: [store('https://c.example', 't'.repeat(25000))] });
            await close(row);
        });

        await check('an export with malformed or contradictory metadata is refused and keeps the earlier copy', async () => {
            const a = actor(8);
            const before = { cookies: [cookie('.a.example')], origins: [store('https://a.example', 'old a')] };
            await saved.write(owner, a, before);
            const row = await open(a);
            for (const answer of [
                { cookies: [], origins: [], session_origins: 'https://a.example' },
                { cookies: [], origins: [], session_origins: null },
                { cookies: [], origins: [], session_origins: [store('file:///etc', 'tab')] },
                { cookies: [], origins: [], complete: false },
                { cookies: [{ ...cookie('.a.example'), secure: 'yes' }], origins: [] },
                { cookies: [{ ...cookie('.a.example'), sameSite: 'Sideways' }], origins: [] },
                { cookies: [{ ...cookie('.a.example'), partitionKeyOpaque: true }], origins: [] },
                { cookies: [{ ...cookie('.a.example'), sourcePort: 0 }], origins: [] },
                { cookies: [{ ...cookie('.a.example'), partitionKey: 'a.example' }], origins: [] },
                // An origin both returned and named as not returned: neither copy is known to be the latest.
                { cookies: [], origins: [store('https://a.example', 'latest a')], omitted_origins: ['https://a.example'] },
                { cookies: [], origins: [store('https://a.example', 'latest a')], pending_origins: ['https://a.example/'] },
            ]) {
                exportAs = () => answer;
                const r = await save(row);
                assert.equal(r.status, 502, JSON.stringify(answer) + ' ' + r.text);
                assert.deepEqual(await saved.read(owner, a), before, 'unchanged after ' + JSON.stringify(answer));
            }
            exportAs = () => ({ cookies: [{ ...cookie('.a.example', 'new'), secure: true, sameSite: 'Lax', sourcePort: 443, partitionKey: { topLevelSite: 'https://a.example', hasCrossSiteAncestor: false } }], origins: [], session_origins: [] });
            const ok = await save(row);
            assert.equal(ok.status, 200, ok.text);
            assert.deepEqual(ok.json, { saved: true, complete: true, kept: [], dropped: [] });
            await close(row);
        });

        await check('a Save that finds its computer closed, still opening or keeping no sign-ins is not answered as saved', async () => {
            const a = actor(9);
            const before = { cookies: [cookie('.a.example')], origins: [store('https://a.example', 'old a')] };
            await saved.write(owner, a, before);
            const row = await open(a);
            await close(row); // the close took its turn first
            const late = await save(row);
            assert.equal(late.status, 409, late.text);
            assert.equal(late.json.code, 'run.session.not_running');

            const next = await open(a);
            await t.db.exec("UPDATE run_sessions SET state='starting' WHERE id=$1", [next.id]);
            desksOn.set(next.desk, { cookies: [], origins: [] }); // a browser whose saved copy is not in yet
            const opening = await save(next);
            assert.equal(opening.status, 409, opening.text);
            assert.equal(opening.json.code, 'run.session.not_running');
            assert.deepEqual(await saved.read(owner, a), before, 'an opening computer does not replace the copy');
            await t.db.exec("UPDATE run_sessions SET state='running' WHERE id=$1", [next.id]);
            desksOn.set(next.desk, structuredClone(before));
            await close(next);

            const { row: plain } = await sessions.create(owner, 'service:actor', { kind: 'browser', machine: host });
            await sessions.tick();
            const none = await save(plain);
            assert.equal(none.status, 409, none.text);
            assert.equal(none.json.code, 'run.profile.none');
            await close(plain);
        });

        await check('the end detail and the ended event name no saved site, so a sign-out leaves none behind', async () => {
            const a = actor(10);
            await saved.write(owner, a, { cookies: [cookie('.a.example')], origins: [store('https://s.example', 'old s')], session_origins: [store('https://bank.example', 'tab fixture')] });
            const row = await open(a);
            // The computer returns its latest site storage of another origin and names s.example as not returned.
            desksOn.get(row.desk).origins = [store('https://n.example', 'new n')];
            exportAs = (live) => ({ ...live, omitted_origins: ['https://s.example'] });
            const ended = await sessions.finish(await sessions.get(row.id), 'ended', 'the owner closed it');
            assert.equal(ended.end_detail, 'the owner closed it. This computer did not return some site storage, so the earlier saved copy of it is kept. Tab data saved earlier is kept but not restored on this computer; sign out of its site to remove it.');
            assert.deepEqual((await saved.read(owner, a)).origins, [store('https://n.example', 'new n'), store('https://s.example', 'old s')], 'the returned value and the kept one');
            const event = await t.db.one('SELECT envelope FROM run_events_outbox WHERE event_id=$1', ['run:' + row.id + ':run.session.ended']);
            const plain = JSON.stringify([ended, (await t.call('GET', '/api/v1/sessions/' + row.id, ownerAuth)).json, event]);
            for (const site of ['bank.example', 's.example', 'a.example', 'n.example']) assert.ok(!plain.includes(site), `${site} is only in the sealed copy`);
            const sites = await t.call('GET', '/api/v1/actor-profiles/' + a + '/sites', ownerAuth);
            assert.deepEqual(sites.json, { sites: ['a.example', 'bank.example', 'n.example', 's.example'], kept: [{ category: 'tab data', sites: ['bank.example'], restored: false }] }, 'the owner still sees every saved site');
        });

        await check('reading the sites while the computer cannot save answers the saved copy and says the latest changes are not saved', async () => {
            const a = actor(11);
            const before = { cookies: [cookie('.a.example')], origins: [store('https://t.example', 'old t')] };
            await saved.write(owner, a, before);
            const row = await open(a);
            for (const [answer, reason] of [
                [() => null, 'This computer did not return its sign-ins in full; the earlier saved copy is kept.'],
                [() => ({ cookies: [], origins: [store('https://big.example', 'x'.repeat(48000))] }), 'Saved sign-ins exceed this computer’s limit.'],
            ]) {
                exportAs = answer;
                const r = await t.call('GET', '/api/v1/actor-profiles/' + a + '/sites', ownerAuth);
                assert.equal(r.status, 200, r.text);
                assert.deepEqual(r.json, { sites: ['a.example', 't.example'], unsaved: { reason } });
                assert.deepEqual(await saved.read(owner, a), before, 'the saved copy is unchanged');
            }
            await close(row);
        });

        await check('a restored snapshot opens its saved copy on the computer without the kept tab data', async () => {
            const a = actor(12);
            const copy = { cookies: [cookie('.a.example')], origins: [store('https://a.example', 'site')], session_origins: [store('https://bank.example', 'tab fixture')] };
            await saved.write(owner, a, copy);
            const id = newSessionId();
            await t.db.exec(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, template, actor_id, machine_asked, created_at, updated_at)
                VALUES ($1, $2, 'browser', 'ended', 1024, 700, 900, 300, 'd', 'kept-browser', $3, $4, 1, 1)`, [id, owner, a, host]);
            const ended = await sessions.get(id);
            const snap = await sessions.takeSnapshot(ended);
            const { row } = await sessions.restoreSnapshot(ended, snap.id);
            imported.length = 0;
            await sessions.tick();
            const running = await sessions.get(row.id);
            assert.equal(running.state, 'running', `the restored computer opened (${running.end_detail || ''})`);
            assert.deepEqual(imported, [{ cookies: copy.cookies, origins: copy.origins }], 'only Link\'s wire profile is sent');
            assert.deepEqual(await saved.read(owner, a), copy, 'the kept tab data stays in the saved copy');
            await close(running);
        });

        await check('a snapshot whose computer closes while its sign-ins are saved is still taken from the saved copy', async () => {
            const a = actor(13);
            await saved.write(owner, a, { cookies: [cookie('.a.example')], origins: [] });
            const row = await open(a);
            // The close commits after the snapshot read the session as running and before the save took the lock.
            const maybe = t.db.maybe;
            let reads = 0;
            t.db.maybe = async (...args) => {
                const r = await maybe.apply(t.db, args);
                if (/FROM run_sessions WHERE id = \$1/.test(args[0]) && args[1] && args[1][0] === row.id && ++reads === 1) {
                    await t.db.exec("UPDATE run_sessions SET state='ended' WHERE id=$1", [row.id]);
                }
                return r;
            };
            let snap;
            try { snap = await sessions.takeSnapshot(row); } finally { t.db.maybe = maybe; }
            assert.equal(snap.session_id, row.id);
            assert.equal(snap.actor_id, a);
            desksOn.delete(row.desk);
        });

        await check('an end save whose export returns an origin it also names as not returned keeps the earlier copy', async () => {
            const a = actor(15);
            const before = { cookies: [cookie('.a.example')], origins: [store('https://s.example', 'old s')] };
            await saved.write(owner, a, before);
            const row = await open(a);
            desksOn.get(row.desk).cookies = [cookie('.a.example', 'new')];
            desksOn.get(row.desk).origins = [store('https://s.example', 'latest s')];
            exportAs = (live) => ({ ...live, omitted_origins: ['https://s.example'] });
            const ended = await sessions.finish(await sessions.get(row.id), 'ended');
            assert.equal(ended.end_detail, 'The last sign-in changes could not be saved; the earlier saved copy is kept.');
            assert.deepEqual(await saved.read(owner, a), before, 'neither the returned nor the earlier value was written as the latest');
        });

        await check('a copy saved as incomplete opens with its cookie/site storage core on a computer not trusted with tab data, and stays as saved', async () => {
            // main's rule (restoreProfile): such a computer gets profiles.core(), and the owner is told.
            for (const [n, field] of [[16, 'omitted_origins'], [17, 'pending_origins']]) {
                const a = actor(n);
                const legacy = { cookies: [cookie('.a.example')], origins: [store('https://a.example', 'a')], [field]: ['https://b.example'], session_origins: [store('https://t.example', 'tab fixture')] };
                await saved.write(owner, a, legacy);
                imported.length = 0;
                const row = await open(a);
                assert.deepEqual(imported, [{ cookies: legacy.cookies, origins: legacy.origins }], 'only the core, never tab data or the report');
                assert.ok(row.reasons.some(r => /Saved session storage was not sent/.test(r)), JSON.stringify(row.reasons));
                await close(row);
                assert.deepEqual(await saved.read(owner, a), legacy, 'the saved copy is unchanged');
            }
        });

        await check('a computer trusted with tab data saves its latest; earlier tab data of a site it did not return is kept and named', async () => {
            const a = actor(20);
            const copy = { cookies: [cookie('.a.example')], origins: [store('https://a.example', 'old a')], session_origins: [store('https://a.example', 'old tab a'), store('https://b.example', 'old tab b')] };
            await saved.write(owner, a, copy);
            const row = await open(a, capable);
            assert.deepEqual(imported.at(-1), copy, 'the whole copy was offered');
            // Link's owner form: b's tab data could not be read this time.
            exportAs = (live) => ({ cookies: live.cookies, origins: [store('https://a.example', 'new a')], session_origins: [store('https://a.example', 'new tab a')], omitted_origins: ['https://b.example'] });
            const r = await save(row);
            assert.equal(r.status, 200, r.text);
            assert.deepEqual(r.json, { saved: true, complete: false, kept: [{ category: 'tab data', sites: ['b.example'], restored: false }], dropped: [] });
            assert.deepEqual(await saved.read(owner, a), { cookies: copy.cookies, origins: [store('https://a.example', 'new a')],
                session_origins: [store('https://a.example', 'new tab a'), store('https://b.example', 'old tab b')], omitted_origins: ['https://b.example'] });
            // An origin whose site storage came back while its tab data did not is not a contradiction on this computer.
            exportAs = () => ({ cookies: copy.cookies, origins: [store('https://a.example', 'newer a')], session_origins: [], omitted_origins: ['https://a.example', 'https://b.example'] });
            const again = await save(row);
            assert.equal(again.status, 200, again.text);
            assert.deepEqual((await saved.read(owner, a)).origins, [store('https://a.example', 'newer a')]);
            assert.deepEqual((await saved.read(owner, a)).session_origins, [store('https://a.example', 'new tab a'), store('https://b.example', 'old tab b')]);
            exportAs = () => ({ cookies: copy.cookies, origins: [], session_origins: [] });
            const cleared = await save(row);
            assert.deepEqual(cleared.json, { saved: true, complete: true, kept: [], dropped: [] });
            assert.deepEqual((await saved.read(owner, a)).session_origins, [], 'an empty list from this computer clears the tab data');
            await close(row);
        });

        await check('saved sign-ins never move through the general command route, for a guest, an AI or the owner', async () => {
            const a = actor(18);
            await saved.write(owner, a, { cookies: [cookie('.bank.example', 'owner secret fixture')], origins: [store('https://bank.example', 'owner storage fixture')] });
            const row = await open(a);
            const guestSubject = ids.newId('user');
            const guest = { token: t.network.signUser({ subject: guestSubject }) };
            const granted = await t.call('POST', '/api/v1/sessions/' + row.id + '/control/grant', { ...ownerAuth, body: { holder: { kind: 'person', subject: guestSubject } } });
            assert.equal(granted.status, 200, granted.text);
            reached.length = 0;
            for (const value of [{ action: 'profile_export' }, { action: 'profile_import', profile: { cookies: [], origins: [] } }, { action: 'profile_sign_out', site: 'bank.example' }]) {
                const r = await t.call('POST', '/api/v1/sessions/' + row.id + '/commands', { ...guest, body: { kind: 'browser', value } });
                assert.equal(r.status, 403, value.action + ' ' + r.text);
                assert.equal(r.json.code, 'run.fill.internal_action');
                assert.ok(!r.text.includes('fixture'), 'nothing of the owner\'s sign-ins is answered');
            }
            await t.call('POST', '/api/v1/sessions/' + row.id + '/control/take', ownerAuth);
            const own = await t.call('POST', '/api/v1/sessions/' + row.id + '/commands', { ...ownerAuth, body: { kind: 'browser', value: { action: 'profile_export' } } });
            assert.equal(own.status, 403, own.text);
            const ai = { token: t.network.signService({ sub: 'svc:actor', cap: ['run.session.control'] }), headers: { 'X-OV-Subject': subject } };
            const viaAi = await t.call('POST', '/api/v1/sessions/' + row.id + '/commands', { ...ai, body: { kind: 'browser', value: { action: 'profile_export' } } });
            assert.equal(viaAi.status, 403, viaAi.text);
            assert.deepEqual(reached, [], 'no profile command reached the desk');
            assert.deepEqual(desksOn.get(row.desk).cookies, [cookie('.bank.example', 'owner secret fixture')], 'the live sign-ins are untouched');
            await close(row);
        });

        // Last: it marks this file's owner erased.
        await check('reading the sites of a person whose account was erased after the read found the computer is refused, never answered', async () => {
            const a = actor(19);
            await saved.write(owner, a, { cookies: [cookie('.a.example')], origins: [] });
            const row = await open(a);
            const before = await t.db.one('SELECT sealed, updated_at FROM run_actor_profiles WHERE owner=$1 AND actor_id=$2', [owner, a]);
            // The erasure's mark as its transaction leaves it for a read that already found the running computer
            // (server/jobs/erased-subjects.js): the save under the read takes the mark's lock and must stop there.
            await t.db.tx(async (tx) => { await require('../server/jobs/erased-subjects').mark(tx, [owner], now); });
            await assert.rejects(() => sessions.profileSites(owner, a), (e) => e.status === 403 && e.code === 'run.session.account_deleted');
            assert.deepEqual(await t.db.one('SELECT sealed, updated_at FROM run_actor_profiles WHERE owner=$1 AND actor_id=$2', [owner, a]), before, 'nothing was written');
            // Clean-up only: a close, too, takes the lock an erased person is refused at.
            await t.db.exec('DELETE FROM run_erased_subjects WHERE subject = $1', [owner]);
            await close(row);
        });
    } finally { await t.close(); }
})().then(done).catch(error => { console.error(error); process.exitCode = 1; });
