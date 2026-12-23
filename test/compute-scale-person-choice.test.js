'use strict';
// The autoscaler rents only for demand a rental can serve, and counts only the capacity the waiting person may use:
// a session with an origin list runs only on the person's own unshared desk, so it never pays for a rental; a
// community machine serves only a person who chose community machines, so its free slot does not stand in for an
// official rental for a person who did not (sessions/service.js candidates(), server/placement-choices.js).
// "Community" is what the waiting person sees, not what the compute owner sees: Bot answers per person, so the compute
// owner's lent machine is community to the person, and the person's own lent machine is theirs.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { testDb } = require('./helpers/db');
const { createBroker } = require('../server/compute/broker');
const { createPlacementChoices } = require('../server/placement-choices');
const { createDeskClient } = require('../server/sessions/desks');

(async () => {
    const now = Date.UTC(2026, 11, 22);
    const OWNER = ids.newId('user');
    const M = ids.newId('device');
    const OFFICIAL = ids.newId('device');
    // One entry as Bot writes it (OpenVibe.Bot server/api/desk-leases.js GET /desk-hosts).
    const botHost = (trust) => ({ machine_id: ids.newId('device'), trust, shared: trust !== 'user-owned', online: true, region: null, kinds: ['browser'],
        max_browser_desks: 2, used: 0, free: 2, limits: null });
    const host = (machine_id, trust, shared = true) => ({ machine_id, trust, shared, online: true, free: 1, max_browser_desks: 2 });
    // The compute owner's own machine, busy: it shows the waiting person how Bot labels the compute owner's machines for
    // them (first-party when Bot lists that owner as a first-party desk owner), so it tells how a rental would look.
    const OWNED = ids.newId('device');
    const busy = (trust) => ({ ...host(OWNED, trust, trust !== 'user-owned'), free: 0 });
    // views[subject] is the host list Bot gives that subject; 'owner' is the compute owner, 'person' (and 'other') waiters.
    const scenarios = [
        { name: 'an overdue session with an origin list asks for no rental', origins: ['https://example.org'], rented: false },
        { name: 'the same session without an origin list does ask for one', optedIn: true, rented: true },
        { name: 'a free community slot does not stand in for an official rental for an opted-out person',
            views: { owner: [host(M, 'community'), busy('user-owned')], person: [host(M, 'community'), busy('first-party')] }, rented: true },
        { name: 'a free community slot serves a person who chose community machines', optedIn: true,
            views: { owner: [host(M, 'community')], person: [host(M, 'community')] }, rented: false },
        { name: 'a free community slot does not serve a session whose requirements leave community out', optedIn: true, trust: ['first-party', 'partner'],
            views: { owner: [host(M, 'community'), busy('user-owned')], person: [host(M, 'community'), busy('first-party')] }, rented: true },
        // Review point 3: the compute owner's own machine, lent, is community to the waiting person. A rental joins as
        // the compute owner's machine too, so it would be community to them as well: placement would never lease it to
        // an opted-out person, and buying it only burns money (review 4f66e49f point 1).
        { name: 'the compute owner\'s lent machine, community to an opted-out person, buys them no rental that would be community too',
            views: { owner: [host(M, 'user-owned')], person: [host(M, 'community')] }, rented: false },
        { name: 'a person whose requirements leave community out gets no rental the compute owner\'s machines show as community', optedIn: true, trust: ['first-party'],
            views: { owner: [host(M, 'user-owned')], person: [host(M, 'community')] }, rented: false },
        { name: 'with none of the compute owner\'s machines in view, a rental is community to an opted-out person: no rental',
            views: { owner: [host(M, 'community')], person: [host(M, 'community')] }, rented: false },
        { name: 'control: the compute owner\'s machines first-party to an opted-out person, a rental serves them',
            views: { owner: [busy('user-owned')], person: [busy('first-party')] }, rented: true },
        { name: 'control: the compute owner\'s own wait rents, a rental being their own machine', self: true, rented: true },
        { name: 'the compute owner\'s lent machine serves a person who chose community machines', optedIn: true,
            views: { owner: [host(M, 'user-owned')], person: [host(M, 'community')] }, rented: false },
        { name: 'the compute owner\'s unlent machine, absent from the person\'s view, does not stand in for a rental', optedIn: true,
            views: { owner: [host(M, 'user-owned', false)], person: [] }, rented: true },
        // Review point 4: the waiting person's own lent machine is community to the compute owner, but theirs.
        { name: 'the person\'s own lent machine serves them although they did not choose community machines',
            views: { owner: [host(M, 'community')], person: [host(M, 'user-owned')] }, rented: false },
        // One free official slot and one free community slot, two overdue people: the older one may use either, the
        // newer one (opted out) only the official one. Both are served, so nothing is rented.
        { name: 'two overdue people share the free slots each may use', otherOptedIn: true, other: true,
            views: { owner: [host(M, 'community'), host(OFFICIAL, 'first-party')], person: [host(M, 'community'), host(OFFICIAL, 'first-party')],
                other: [host(M, 'community'), host(OFFICIAL, 'first-party')] }, rented: false },
        // An error is never read as "no machine the person can use".
        { name: 'a person\'s machines that cannot be read rent nothing', hostsFail: true,
            views: { owner: [host(M, 'community')] }, rented: false },
        { name: 'a person\'s choice that cannot be read rents nothing', choiceFails: true,
            views: { owner: [host(M, 'community')], person: [host(M, 'community')] }, rented: false },
        // Review point 3 (ae2289e6): a pool that rents at once (wait target 0) must not read an unread wait as overdue.
        { name: 'a person\'s machines that cannot be read rent nothing at a zero wait target', hostsFail: true, target: 0,
            views: { owner: [host(M, 'community')] }, rented: false },
        { name: 'a person\'s choice that cannot be read rents nothing at a zero wait target', choiceFails: true, target: 0,
            views: { owner: [host(M, 'community')], person: [host(M, 'community')] }, rented: false },
        { name: 'control: a readable opted-out person at a zero wait target does ask for a rental', target: 0,
            views: { owner: [host(M, 'community'), busy('user-owned')], person: [host(M, 'community'), busy('first-party')] }, rented: true },
    ];
    const wrong = [];
    for (const s of scenarios) {
        const t = await testDb();
        const created = [];
        const person = s.self ? OWNER : ids.newId('user');
        const other = ids.newId('user');
        const views = s.views || { owner: [] };
        const inventory = {};
        // The busy marker machine is the compute owner's, outside the pool: it only shows how Bot labels that owner.
        for (const h of views.owner.filter((x) => x.machine_id !== OWNED)) inventory[h.machine_id] = { pool: 'p', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' };
        const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER, inventory,
            pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 2, ...(s.target != null ? { target_wait_ms: s.target } : {}) } },
            providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
        const adapters = { hetzner: {
            quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 }],
            provision: async () => { created.push('hetzner'); return { id: 'remote-1' }; },
            health: async () => ({ state: 'running' }), release: async () => {},
        } };
        const desks = { enabled: true, hosts: async (subject) => {
            const who = String(subject).replace(/^user:/, '') === OWNER ? 'owner' : subject === person ? 'person' : subject === other ? 'other' : null;
            if (s.hostsFail && who !== 'owner') throw Object.assign(new Error('Bot unreachable'), { code: 'run.session.bot_unavailable', retryable: true });
            return (who && views[who]) || [];
        } };
        const real = createPlacementChoices({ db: t.db, now: () => now });
        const choices = s.choiceFails ? { ...real, get: async (subject, opts) => {
            if (opts && opts.strict) throw Object.assign(new Error('database unavailable'), { code: 'db.down' });
            return real.get(subject, opts);
        } } : real;
        try {
            if (s.optedIn) await t.db.query('INSERT INTO run_placement_choices (subject, community, updated_at) VALUES ($1, true, $2)', [person, now]);
            if (s.otherOptedIn) await t.db.query('INSERT INTO run_placement_choices (subject, community, updated_at) VALUES ($1, true, $2)', [other, now]);
            const wait = (id, who, at) => t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool, requirements, task_origins)
                VALUES ($1, $2, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $3, $3, 'p', $4, $5)`,
            [id, 'user:' + who, at, s.trust ? JSON.stringify({ trust: s.trust }) : null, s.origins ? JSON.stringify(s.origins) : null]);
            if (s.other) {
                await wait('ses_older', other, now - 90000);
                await wait('ses_wait', person, now - 60000);
            } else await wait('ses_wait', person, now - 60000);
            await createBroker({ db: t.db, config, adapters, desks, choices, now: () => now, log: { warn() {} } }).tick();
            if (created.length !== (s.rented ? 1 : 0)) wrong.push(`${s.name}: rented ${created.length}`);
            else console.log('ok -', s.name);
        } finally { await t.close(); }
    }

    // Review point 4 (ae2289e6): the rental is bought for the wait it serves. An older EU wait takes the one free desk;
    // the newer US wait is the one left waiting, so the rental must be a US machine, never one to the EU wait's needs.
    {
        const t = await testDb();
        try {
            const eu = ids.newId('user'), us = ids.newId('user');
            const desk = host(OFFICIAL, 'first-party');
            const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER,
                inventory: { [OFFICIAL]: { pool: 'p', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' } },
                pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 3 } },
                providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
            const bought = [];
            const quote = (id, region, hourly) => ({ provider: 'hetzner', id, hourly, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region, tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 });
            const adapters = { hetzner: {
                quote: async () => [quote('cx-eu', 'eu', 0.05), quote('cx-us', 'us', 0.1)],
                provision: async (q) => { bought.push(q.region); return { id: 'remote-' + bought.length }; },
                health: async () => ({ state: 'running' }), release: async () => {},
            } };
            const desks = { enabled: true, hosts: async (subject) => [desk, busy(String(subject).replace(/^user:/, '') === OWNER ? 'user-owned' : 'first-party')] };
            const wait = (id, who, at, region) => t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool, requirements)
                VALUES ($1, $2, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $3, $3, 'p', $4)`, [id, 'user:' + who, at, JSON.stringify({ region })]);
            await wait('ses_eu', eu, now - 90000, 'eu');
            await wait('ses_us', us, now - 60000, 'us');
            await createBroker({ db: t.db, config, adapters, desks, choices: createPlacementChoices({ db: t.db, now: () => now }), now: () => now, log: { warn() {} } }).tick();
            assert.deepEqual(bought, ['us'], 'one rental, in the region of the wait no free desk serves');
            console.log('ok - the rental is bought to the needs of the wait left unserved, not of an older served one');
        } catch (e) { wrong.push('purchase for the unserved wait: ' + e.message); } finally { await t.close(); }
    }

    // Review point 4 (5456888b): arrival order reversed. The older US wait cannot use the one free EU desk (placement's
    // choose() refuses it outside the wait's region), so the desk serves the newer EU wait and the rental is for the US
    // wait. Matching that ignored region gave the EU desk to the US wait and bought an EU machine nobody lacked.
    {
        const t = await testDb();
        try {
            const eu = ids.newId('user'), us = ids.newId('user');
            const desk = host(OFFICIAL, 'first-party');
            const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER,
                inventory: { [OFFICIAL]: { pool: 'p', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' } },
                pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 3 } },
                providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
            const bought = [];
            const quote = (id, region, hourly) => ({ provider: 'hetzner', id, hourly, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region, tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 });
            const adapters = { hetzner: {
                quote: async () => [quote('cx-eu', 'eu', 0.05), quote('cx-us', 'us', 0.1)],
                provision: async (q) => { bought.push(q.region); return { id: 'remote-' + bought.length }; },
                health: async () => ({ state: 'running' }), release: async () => {},
            } };
            const desks = { enabled: true, hosts: async (subject) => [desk, busy(String(subject).replace(/^user:/, '') === OWNER ? 'user-owned' : 'first-party')] };
            const wait = (id, who, at, region) => t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool, requirements)
                VALUES ($1, $2, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $3, $3, 'p', $4)`, [id, 'user:' + who, at, JSON.stringify({ region })]);
            await wait('ses_us', us, now - 90000, 'us');
            await wait('ses_eu', eu, now - 60000, 'eu');
            await createBroker({ db: t.db, config, adapters, desks, choices: createPlacementChoices({ db: t.db, now: () => now }), now: () => now, log: { warn() {} } }).tick();
            assert.deepEqual(bought, ['us'], 'the free EU desk serves the EU wait; the US wait gets a US rental');
            console.log('ok - a free desk outside a wait\'s region does not stand in for that wait\'s rental');
        } catch (e) { wrong.push('region-aware matching: ' + e.message); } finally { await t.close(); }
    }

    // Review 4f66e49f point 1: a bound rental, idle past its grace, that Bot shows an opted-out waiting person as community
    // (the compute owner's machine) cannot serve that wait. The wait neither buys another rental nor keeps this one from
    // draining; counted as demand it re-bought to the pool limit and held every rental open.
    {
        const t = await testDb();
        try {
            const person = ids.newId('user');
            const bought = [];
            const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER, inventory: {},
                pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 3 } },
                providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
            const adapters = { hetzner: {
                quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 }],
                provision: async () => { bought.push('hetzner'); return { id: 'remote-' + (bought.length + 1) }; },
                health: async () => ({ state: 'running' }), release: async () => {},
            } };
            await t.db.query(`INSERT INTO run_compute_rentals (id, pool, provider, remote_id, machine, state, month, currency, hourly_micros, reserved_micros, quote, created_at, deadline, idle_since)
                VALUES ('ov-idle', 'p', 'hetzner', 'remote-1', $1, 'running', '2026-12', 'USD', 100000, 200000, $2, $3, $4, $5)`,
            [M, JSON.stringify({ tier: 'dedicated', ram_mb: 8192, region: 'eu', billing_seconds: 3600 }), now - 900000, now + 3600000, now - 700000]);
            await t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool)
                VALUES ('ses_wait', $1, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $2, $2, 'p')`, ['user:' + person, now - 60000]);
            const desks = { enabled: true, hosts: async (subject) => {
                const mine = String(subject).replace(/^user:/, '') === OWNER;
                return [{ ...host(M, mine ? 'user-owned' : 'community', !mine), free: 2 }];   // idle: both desks free
            } };
            await createBroker({ db: t.db, config, adapters, desks, choices: createPlacementChoices({ db: t.db, now: () => now }), now: () => now, log: { warn() {} } }).tick();
            assert.deepEqual(bought, [], 'no rental bought for a wait a rental cannot serve');
            assert.equal((await t.db.maybe("SELECT state FROM run_compute_rentals WHERE id='ov-idle'")).state, 'draining', 'the idle rental drains');
            console.log('ok - a wait no rental can serve neither buys one nor holds an idle rental open');
        } catch (e) { wrong.push('idle rental and an unrentable wait: ' + e.message); } finally { await t.close(); }
    }

    // Review point 3 (5456888b): through the real desk client, Bot's 404 or a reply that is not a host list is a failed
    // read, never "this person has no machine", for the waiting person and for the compute owner alike.
    // The compute owner's own busy machine, as Bot lists it to the compute owner and, first-party, to the waiting person:
    // a rental would be first-party to them too, so the controls below may rent for an opted-out person.
    const OWN_ID = ids.newId('device');
    const ownerOwn = { ...botHost('user-owned'), machine_id: OWN_ID, free: 0, name: 'busy' };
    const firstParty = { ...botHost('first-party'), machine_id: OWN_ID, free: 0 };
    for (const c of [
        { name: 'Bot\'s 404 for a waiting person\'s machines rents nothing', person: 'missing', rented: false },
        { name: 'Bot\'s malformed reply for a waiting person\'s machines rents nothing', person: 'malformed', rented: false },
        { name: 'Bot\'s reply without a host list for a waiting person rents nothing', person: 'nolist', rented: false },
        { name: 'Bot\'s 404 for the compute owner\'s machines rents nothing', owner: 'missing', rented: false },
        { name: 'control: Bot\'s host list with no free machine for a waiting person does rent', person: { hosts: [firstParty] }, rented: true },
        // Review point 3 (275de232): a list whose entries Run cannot read is a failed read too, never "no usable machine".
        { name: 'Bot\'s host list with an empty entry for a waiting person rents nothing', person: { hosts: [{}] }, rented: false },
        { name: 'Bot\'s host list with a null entry for a waiting person rents nothing', person: { hosts: [null] }, rented: false },
        { name: 'Bot\'s host entry with an unknown trust class rents nothing', person: { hosts: [{ ...botHost('community'), trust: 'nearby' }] }, rented: false },
        { name: 'Bot\'s host entry without a free count rents nothing', person: { hosts: [{ ...botHost('community'), free: undefined }] }, rented: false },
        { name: 'Bot\'s host entry without a machine id rents nothing', person: { hosts: [{ ...botHost('community'), machine_id: '' }] }, rented: false },
        { name: 'Bot\'s host list with an empty entry for the compute owner rents nothing', owner: { hosts: [{}] }, rented: false },
        // Review point 3 (ed301777): a machine id that is not Bot's device id names no machine Run can match, so the entry
        // is unreadable however valid the rest of it is; and one machine listed twice is two answers about one desk.
        { name: 'Bot\'s host entry with a blank machine id rents nothing', person: { hosts: [{ ...botHost('community'), machine_id: ' ' }] }, rented: false },
        { name: 'Bot\'s host entry with a padded machine id rents nothing', person: { hosts: [{ ...botHost('community'), machine_id: ' ' + M }] }, rented: false },
        { name: 'Bot\'s host entry with a machine id of another shape rents nothing', person: { hosts: [{ ...botHost('community'), machine_id: 'machine-1' }] }, rented: false },
        { name: 'Bot\'s host list naming one machine twice rents nothing', person: { hosts: [{ ...botHost('community'), machine_id: M }, { ...botHost('user-owned'), machine_id: M }] }, rented: false },
        { name: 'Bot\'s compute owner list with a blank machine id rents nothing', owner: { hosts: [{ ...botHost('first-party'), machine_id: ' ' }] }, rented: false },
        { name: 'control: Bot\'s full community host entry, for a person who did not choose community, does rent', person: { hosts: [botHost('community'), firstParty] }, rented: true },
        // Review 4f66e49f point 1: Bot's own default, the compute owner's lent machines community to everyone else, so a
        // rental would be community to this opted-out person and placement would never lease it to them.
        { name: 'Bot showing the compute owner\'s machine as community to an opted-out person rents nothing', person: { hosts: [{ ...firstParty, trust: 'community' }] }, rented: false },
        { name: 'Bot\'s empty host list for an opted-out person rents nothing: a rental would be community to them', person: { hosts: [] }, rented: false },
    ]) {
        const t = await testDb();
        try {
            const person = ids.newId('user');
            const created = [];
            const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER, inventory: {},
                pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 2 } },
                providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
            const adapters = { hetzner: {
                quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 }],
                provision: async () => { created.push('hetzner'); return { id: 'remote-1' }; },
                health: async () => ({ state: 'running' }), release: async () => {},
            } };
            const reply = (mode) => mode && typeof mode === 'object' ? new Response(JSON.stringify(mode), { status: 200 })
                : mode === 'missing' ? new Response(JSON.stringify({ code: 'not_found' }), { status: 404 })
                : mode === 'malformed' ? new Response('<html>gateway</html>', { status: 200 })
                    : mode === 'nolist' ? new Response(JSON.stringify({ ok: true }), { status: 200 })
                        : new Response(JSON.stringify({ hosts: [] }), { status: 200 });
            const desks = createDeskClient({ config: { oauth: { clientId: 'run', clientSecret: 'test-only' }, network: { internalUrl: 'https://network.test' },
                dispatch: { botUrl: 'https://bot.test', botAudience: 'openvibe.bot', timeoutMs: 1000 } }, now: () => now, fetchImpl: async (url, options) => {
                if (url.endsWith('/oauth/token')) return new Response(JSON.stringify({ access_token: 'test-only', token_type: 'Bearer', expires_in: 3600 }), { status: 200 });
                const subject = String(options.headers['X-OV-Subject']).replace(/^user:/, '');
                return reply(subject === OWNER ? (c.owner ?? { hosts: [ownerOwn] }) : c.person);
            } });
            await t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool)
                VALUES ('ses_wait', $1, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $2, $2, 'p')`, ['user:' + person, now - 60000]);
            await createBroker({ db: t.db, config, adapters, desks, choices: createPlacementChoices({ db: t.db, now: () => now }), now: () => now, log: { warn() {} } }).tick();
            if (created.length !== (c.rented ? 1 : 0)) wrong.push(`${c.name}: rented ${created.length}`);
            else console.log('ok -', c.name);
        } catch (e) { wrong.push(`${c.name}: ${e.message}`); } finally { await t.close(); }
    }
    {
        // Placement keeps its answer: a 404 there is still "nowhere to place yet", so the session waits.
        const client = createDeskClient({ config: { oauth: { clientId: 'run', clientSecret: 'test-only' }, network: { internalUrl: 'https://network.test' },
            dispatch: { botUrl: 'https://bot.test', botAudience: 'openvibe.bot', timeoutMs: 1000 } }, now: () => now, fetchImpl: async (url) => url.endsWith('/oauth/token')
            ? new Response(JSON.stringify({ access_token: 'test-only', token_type: 'Bearer', expires_in: 3600 }), { status: 200 })
            : new Response('{}', { status: 404 }) });
        try {
            assert.deepEqual(await client.hosts(ids.newId('user')), [], 'placement reads a 404 as no host, as before');
            await assert.rejects(client.hosts(ids.newId('user'), 'browser', { strict: true }), { code: 'run.session.bad_hosts_reply', retryable: true });
            console.log('ok - a strict host read refuses a 404; placement\'s read is unchanged');
        } catch (e) { wrong.push('strict host read: ' + e.message); }
    }

    // The choice read the autoscaler uses: a failed read throws when strict and is never remembered as a choice.
    {
        const t = await testDb();
        try {
            const p = ids.newId('user');
            await t.db.query('INSERT INTO run_placement_choices (subject, community, updated_at) VALUES ($1, true, $2)', [p, now]);
            let down = true;
            const db = { maybe: (...a) => (down ? Promise.reject(new Error('database unavailable')) : t.db.maybe(...a)), query: (...a) => t.db.query(...a) };
            const choices = createPlacementChoices({ db, now: () => now });
            await assert.rejects(choices.get(p, { strict: true }), /database unavailable/);
            assert.equal((await choices.get(p)).community, false, 'placement keeps the safe answer while the read fails');
            down = false;
            assert.equal((await choices.get(p, { strict: true })).community, true, 'a failed read was not cached as "official only"');
            console.log('ok - a choice that cannot be read is an error to the autoscaler and is never cached');
        } catch (e) { wrong.push('strict choice read: ' + e.message); } finally { await t.close(); }
    }
    // Review 178f5bc5 point 2: a person who chooses community machines while the quotes are read is matched, in the
    // recount right before the purchase, to the free community desk: that recount reads the choice afresh, never the
    // pass's earlier answer nor placement's 30 s cache, so nothing is bought. Opting in through Run (the cache cleared)
    // and through another Run process (only the database changed) alike.
    for (const via of ['run', 'another process']) {
        const t = await testDb();
        try {
            const person = ids.newId('user');
            const bought = [];
            const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER,
                inventory: { [M]: { pool: 'p', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' } },
                pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 2 } },
                providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
            const choices = createPlacementChoices({ db: t.db, now: () => now });
            const adapters = { hetzner: {
                quote: async () => {
                    if (via === 'run') await choices.set(person, true);
                    else await t.db.query('INSERT INTO run_placement_choices (subject, community, updated_at) VALUES ($1, true, $2)', [person, now]);
                    return [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 }];
                },
                provision: async () => { bought.push('hetzner'); return { id: 'remote-1' }; },
                health: async () => ({ state: 'running' }), release: async () => {},
            } };
            const desks = { enabled: true, hosts: async (subject) => String(subject).replace(/^user:/, '') === OWNER
                ? [host(M, 'community'), busy('user-owned')] : [host(M, 'community'), busy('first-party')] };
            await t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool)
                VALUES ('ses_wait', $1, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $2, $2, 'p')`, ['user:' + person, now - 60000]);
            await createBroker({ db: t.db, config, adapters, desks, choices, now: () => now, log: { warn() {} } }).tick();
            assert.deepEqual(bought, [], 'the late opt-in lets the free community desk serve the wait; nothing is bought');
            const why = await t.db.many("SELECT detail FROM run_compute_journal WHERE event='scale.decision'");
            assert.ok(why.some((r) => (typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail).result.reason === 'the shortfall ended before the purchase'), 'the recount saw the shortfall end');
            console.log(`ok - a person who opts in (through ${via}) while quotes are read buys no rental: the recount reads the choice afresh`);
        } catch (e) { wrong.push(`late opt-in through ${via}: ` + e.message); } finally { await t.close(); }
    }

    // Review 178f5bc5 point 3: an empty pool (no machine of the compute owner in anyone's view), min_warm 0, an opted-out
    // person. With RUN_COMPUTE_OWNER_FIRST_PARTY=1 (Bot lists the compute owner as a first-party desk owner) a rental is
    // first-party to them and serves the wait; off (the default, Bot's default) it is community and buys nothing. Bot's
    // own view of the compute owner's machines, when there is one, wins over the setting.
    // Review 856c1305 point 3: the setting is read from the environment beside RUN_COMPUTE_OWNER, but the live owner
    // setting (server/compute/settings.js) can name another owner, whom Bot need not list as first-party. The setting
    // then says nothing about the live owner: a rental is community to an opted-out person, and nothing is bought.
    const { loadCompute } = require('../server/compute/config');
    const PREVIOUS = ids.newId('user');
    const on = { RUN_COMPUTE_OWNER: OWNER, RUN_COMPUTE_OWNER_FIRST_PARTY: '1' };
    for (const c of [
        { name: 'an empty pool rents for an opted-out person when the compute owner is configured first-party', env: on, rented: true },
        { name: 'an empty pool rents nothing for an opted-out person with the setting off (Bot\'s default, community)', env: { RUN_COMPUTE_OWNER: OWNER }, rented: false },
        { name: 'Bot showing the compute owner\'s machine as community wins over the setting', env: on,
            owner: [busy('user-owned')], person: [busy('community')], rented: false },
        { name: 'an empty pool rents nothing for a person whose requirements leave first-party out, setting on', env: on, trust: ['community'], rented: false },
        { name: 'after the live owner setting names another owner, the previous owner\'s first-party setting rents nothing for an opted-out person',
            env: { RUN_COMPUTE_OWNER: PREVIOUS, RUN_COMPUTE_OWNER_FIRST_PARTY: '1' }, rented: false },
        { name: 'the setting made beside no environment owner rents nothing for a live owner', env: { RUN_COMPUTE_OWNER_FIRST_PARTY: '1' }, rented: false },
        { name: 'control: the live owner set back to the owner the setting was made for rents again', env: { RUN_COMPUTE_OWNER: 'user:' + OWNER, RUN_COMPUTE_OWNER_FIRST_PARTY: '1' }, rented: true },
    ]) {
        const t = await testDb();
        try {
            const person = ids.newId('user');
            const bought = [];
            const config = { compute: { enabled: true, dry_run: false, owner_first_party: loadCompute(c.env).owner_first_party, inventory: {},
                pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 2 } },
                providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
            // The live owner, as settings.js defines it: a getter over the owner store, here OWNER whatever the environment said.
            Object.defineProperty(config.compute, 'owner', { enumerable: true, get: () => OWNER });
            const adapters = { hetzner: {
                quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 }],
                provision: async () => { bought.push('hetzner'); return { id: 'remote-1' }; },
                health: async () => ({ state: 'running' }), release: async () => {},
            } };
            const desks = { enabled: true, hosts: async (subject) => (String(subject).replace(/^user:/, '') === OWNER ? c.owner : c.person) || [] };
            await t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool, requirements)
                VALUES ('ses_wait', $1, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $2, $2, 'p', $3)`, ['user:' + person, now - 60000, c.trust ? JSON.stringify({ trust: c.trust }) : null]);
            await createBroker({ db: t.db, config, adapters, desks, choices: createPlacementChoices({ db: t.db, now: () => now }), now: () => now, log: { warn() {} } }).tick();
            if (bought.length !== (c.rented ? 1 : 0)) wrong.push(`${c.name}: rented ${bought.length}`);
            else console.log('ok -', c.name);
        } catch (e) { wrong.push(`${c.name}: ${e.message}`); } finally { await t.close(); }
    }
    {
        try {
            assert.equal(loadCompute({ RUN_COMPUTE_OWNER: OWNER }).owner_first_party, '', 'off by default');
            assert.equal(loadCompute({ RUN_COMPUTE_OWNER: OWNER, RUN_COMPUTE_OWNER_FIRST_PARTY: 'true' }).owner_first_party, '', 'only 1 turns it on');
            assert.equal(loadCompute({ RUN_COMPUTE_OWNER: OWNER, RUN_COMPUTE_OWNER_FIRST_PARTY: '1' }).owner_first_party, OWNER, 'bound to the owner it was set beside');
            assert.equal(loadCompute({ RUN_COMPUTE_OWNER_FIRST_PARTY: '1' }).owner_first_party, '', 'no owner, no first-party owner');
            console.log('ok - RUN_COMPUTE_OWNER_FIRST_PARTY is off unless set to 1, and names the environment\'s owner');
        } catch (e) { wrong.push('owner trust switch: ' + e.message); }
    }

    // Review 856c1305 point 4: a queued job that names user-owned machines, whose requester lends one free worker. To
    // the compute owner that worker is community, but the job placer adds the requester's own offer for that job
    // (dispatch/placement.js ownedOffers(), owner === requester) whatever they chose, so its free slot serves the job
    // and nothing is rented. A job that does not name user-owned, an offer of someone else, or one that does not run the
    // class still rents; a list of people's own machines that cannot be read rents nothing.
    {
        const W = ids.newId('device');
        const offer = (owner, extra = {}) => ({ offer_id: 'off_' + W, kind: 'node', node_id: W, trust: 'user-owned', owner, capabilities: ['worker:browser'],
            health: { status: 'up' }, ...extra });
        for (const c of [
            { name: 'a job naming user-owned machines uses the requester\'s own lent worker: no rental', trust: ['user-owned', 'first-party'], owned: 'mine', rented: false },
            { name: 'the requester\'s own worker serves without the person choosing community machines, objective cheapest', trust: ['user-owned', 'first-party'], objective: 'cheapest', owned: 'mine', rented: false },
            { name: 'control: a job that does not name user-owned machines is not placed on the requester\'s worker: rental', trust: ['first-party'], owned: 'mine', rented: true },
            { name: 'control: a worker someone else owns is still community to the requester: rental', trust: ['user-owned', 'first-party'], owned: 'theirs', rented: true },
            { name: 'control: the requester\'s worker that does not run the class serves nothing: rental', trust: ['user-owned', 'first-party'], owned: 'other-class', rented: true },
            { name: 'the people\'s own machines that cannot be read rent nothing for a job naming user-owned', trust: ['user-owned', 'first-party'], owned: 'fails', rented: false },
        ]) {
            const t = await testDb();
            try {
                const requester = ids.newId('user');
                const bought = [];
                const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER, job_pool: 'p',
                    inventory: { [W]: { pool: 'p', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' } },
                    pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 2 } },
                    providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
                const adapters = { hetzner: {
                    quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 }],
                    provision: async () => { bought.push('hetzner'); return { id: 'remote-1' }; },
                    health: async () => ({ state: 'running' }), release: async () => {},
                } };
                // The compute owner sees the requester's lent worker as community, with one free slot.
                const desks = { enabled: true, hosts: async () => [{ ...host(W, 'community'), free_ram_mb: 4096 }, busy('user-owned')] };
                const ownedOffers = async () => {
                    if (c.owned === 'fails') throw Object.assign(new Error('Network answered HTTP 503'), { code: 'run.dispatch.no_offers' });
                    if (c.owned === 'theirs') return [offer(ids.newId('user'))];
                    if (c.owned === 'other-class') return [offer(requester, { capabilities: ['worker:code'] })];
                    return [offer(requester)];
                };
                await t.db.query(`INSERT INTO run_jobs (id, project_id, requester, idempotency_key, class, job, ttl_ms, state, created_at, updated_at)
                    VALUES ($1, 'proj_1', $2, 'idem-own', 'browser', $3, 3600000, 'queued', $4, $4)`,
                [ids.newId('job'), 'user:' + requester, JSON.stringify({ requirements: { kind: 'run.browser', mobility: 'job', latency_class: 'background', objective: c.objective || 'balanced', trust: c.trust } }), now - 60000]);
                await createBroker({ db: t.db, config, adapters, desks, ownedOffers, choices: createPlacementChoices({ db: t.db, now: () => now }), now: () => now, log: { warn() {} } }).tick();
                if (bought.length !== (c.rented ? 1 : 0)) wrong.push(`${c.name}: rented ${bought.length}`);
                else console.log('ok -', c.name);
            } catch (e) { wrong.push(`${c.name}: ${e.message}`); } finally { await t.close(); }
        }
    }

    // The same job through the real job placer: its list of people's own machines (Network's internal read) is what
    // the broker counts, and the placer does place the job on the requester's worker the broker left unrented for.
    {
        const t = await testDb();
        try {
            const { createPlacement } = require('../server/dispatch/placement');
            const W = ids.newId('device'), requester = ids.newId('user');
            const own = { offer_id: 'node:' + W, node_id: W, kind: 'node', region: 'eu', trust: 'user-owned', owner: requester, capabilities: ['worker:browser'],
                health: { status: 'up', checked_at: new Date(now).toISOString() }, pricing: { model: 'prepaid' }, updated_at: new Date(now).toISOString() };
            const fetchImpl = async (url) => {
                if (String(url).endsWith('/oauth/token')) return { ok: true, status: 200, json: async () => ({ access_token: 't', expires_in: 300, token_type: 'Bearer' }) };
                if (String(url).includes('trust=user-owned')) return { ok: true, status: 200, json: async () => ({ offers: [own] }) };
                return { ok: true, status: 200, json: async () => ({ offers: [] }) };
            };
            const placer = createPlacement({ config: { network: { url: 'https://network.invalid', internalUrl: 'http://network.invalid' }, oauth: { clientId: 'run', clientSecret: 'secret-not-real' },
                dispatch: { offersTtlMs: 0, timeoutMs: 1000 }, compute: {} }, now: () => now, fetchImpl, choices: createPlacementChoices({ db: t.db, now: () => now }), log: { warn() {}, debug() {} } });
            const requirements = { kind: 'run.browser', mobility: 'job', latency_class: 'background', objective: 'balanced', trust: ['user-owned', 'first-party'] };
            const bought = [];
            const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER, job_pool: 'p',
                inventory: { [W]: { pool: 'p', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' } },
                pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 2 } },
                providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
            const adapters = { hetzner: {
                quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 }],
                provision: async () => { bought.push('hetzner'); return { id: 'remote-1' }; },
                health: async () => ({ state: 'running' }), release: async () => {},
            } };
            const desks = { enabled: true, hosts: async () => [{ ...host(W, 'community'), free_ram_mb: 4096 }, busy('user-owned')] };
            const job = ids.newId('job');
            await t.db.query(`INSERT INTO run_jobs (id, project_id, requester, idempotency_key, class, job, ttl_ms, state, created_at, updated_at)
                VALUES ($1, 'proj_1', $2, 'idem-own', 'browser', $3, 3600000, 'queued', $4, $4)`, [job, 'user:' + requester, JSON.stringify({ requirements }), now - 60000]);
            await createBroker({ db: t.db, config, adapters, desks, ownedOffers: () => placer.ownedOffers(), choices: createPlacementChoices({ db: t.db, now: () => now }), now: () => now, log: { warn() {} } }).tick();
            assert.deepEqual(bought, [], 'the requester\'s own worker serves the job: no rental');
            const chosen = await placer.choose({ id: job, class: 'browser', requester: 'user:' + requester, job: { requirements } });
            assert.equal(chosen && chosen.node_id, W, 'the job placer places the job on that worker');
            console.log('ok - the broker counts the requester\'s own worker from the job placer\'s own list, where the placer places the job');
        } catch (e) { wrong.push('own worker through the job placer: ' + e.message); } finally { await t.close(); }
    }

    // Review bb1d7a9b point 2: after the compute owner is rotated, a rental bound under the former owner is still live and
    // busy. Bot shows it first-party (it lists the former owner as a first-party desk owner), but a rental bought now
    // joins as the live owner's machine, community to an opted-out person: it would serve nobody. Counted as one of the
    // owner's machines it said "first-party" and bought that rental; only the live owner's own machines tell the trust.
    for (const c of [
        { name: 'a former owner\'s still-bound rental, first-party to an opted-out person, buys them no rental the live owner\'s machines would make community', former: true, rented: false },
        { name: 'control: the live owner\'s own bound rental, first-party to an opted-out person, does buy them one', former: false, rented: true },
    ]) {
        const t = await testDb();
        try {
            const person = ids.newId('user');
            const OLD = ids.newId('device');
            const bought = [];
            const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER, owner_first_party: '',
                inventory: { [M]: { pool: 'p', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' } },
                pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 3 } },
                providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
            const adapters = { hetzner: {
                quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 }],
                provision: async () => { bought.push('hetzner'); return { id: 'remote-' + (bought.length + 1) }; },
                health: async () => ({ state: 'running' }), release: async () => {},
            } };
            await t.db.query(`INSERT INTO run_compute_rentals (id, pool, provider, remote_id, machine, state, month, currency, hourly_micros, reserved_micros, quote, created_at, deadline)
                VALUES ('ov-old', 'p', 'hetzner', 'remote-1', $1, 'running', '2026-12', 'USD', 100000, 200000, $2, $3, $4)`,
            [OLD, JSON.stringify({ tier: 'dedicated', ram_mb: 8192, region: 'eu', billing_seconds: 3600 }), now - 900000, now + 3600000]);
            await t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool)
                VALUES ('ses_wait', $1, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $2, $2, 'p')`, ['user:' + person, now - 60000]);
            const desks = { enabled: true, hosts: async (subject) => {
                const live = String(subject).replace(/^user:/, '') === OWNER;
                // The rental, busy: the former owner's machine (first-party to everyone else), or the live owner's own.
                const old = { ...host(OLD, live && !c.former ? 'user-owned' : 'first-party', !(live && !c.former)), free: 0 };
                return [old, host(M, 'community')];
            } };
            await createBroker({ db: t.db, config, adapters, desks, choices: createPlacementChoices({ db: t.db, now: () => now }), now: () => now, log: { warn() {} } }).tick();
            if (bought.length !== (c.rented ? 1 : 0)) wrong.push(`${c.name}: rented ${bought.length}`);
            else console.log('ok -', c.name);
        } catch (e) { wrong.push(`${c.name}: ${e.message}`); } finally { await t.close(); }
    }

    // Review bb1d7a9b point 3: a job that names user-owned machines and a region. Network advertises the requester's free
    // worker in that region and the operator's inventory says nothing of its region: the job placer places the job there
    // (dispatch/placement.js reads the offer's region), so its slot serves the job and nothing is rented. Reading the
    // region from the inventory alone found the worker outside the job's region and bought an EU rental nobody needed.
    for (const c of [
        { name: 'the requester\'s own worker in the job\'s region by its offer serves the job, the inventory silent on region: no rental', region: 'eu', rented: false },
        { name: 'control: the requester\'s own worker outside the job\'s region by its offer does not serve it: rental', region: 'us', rented: true },
    ]) {
        const t = await testDb();
        try {
            const W = ids.newId('device'), requester = ids.newId('user');
            const bought = [];
            const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER, job_pool: 'p',
                inventory: { [W]: { pool: 'p', ram_mb: 4096, hourly: 0.02, currency: 'USD' } },
                pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 2 } },
                providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
            const adapters = { hetzner: {
                quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 }],
                provision: async () => { bought.push('hetzner'); return { id: 'remote-1' }; },
                health: async () => ({ state: 'running' }), release: async () => {},
            } };
            const desks = { enabled: true, hosts: async () => [{ ...host(W, 'community'), free_ram_mb: 4096 }, busy('user-owned')] };
            const ownedOffers = async () => [{ offer_id: 'off_' + W, kind: 'node', node_id: W, trust: 'user-owned', owner: requester, region: c.region,
                capabilities: ['worker:browser'], health: { status: 'up' } }];
            await t.db.query(`INSERT INTO run_jobs (id, project_id, requester, idempotency_key, class, job, ttl_ms, state, created_at, updated_at)
                VALUES ($1, 'proj_1', $2, 'idem-own', 'browser', $3, 3600000, 'queued', $4, $4)`,
            [ids.newId('job'), 'user:' + requester, JSON.stringify({ requirements: { kind: 'run.browser', mobility: 'job', latency_class: 'background', objective: 'balanced', region: 'eu', trust: ['user-owned', 'first-party'] } }), now - 60000]);
            await createBroker({ db: t.db, config, adapters, desks, ownedOffers, choices: createPlacementChoices({ db: t.db, now: () => now }), now: () => now, log: { warn() {} } }).tick();
            if (bought.length !== (c.rented ? 1 : 0)) wrong.push(`${c.name}: rented ${bought.length}`);
            else console.log('ok -', c.name);
        } catch (e) { wrong.push(`${c.name}: ${e.message}`); } finally { await t.close(); }
    }

    // The twin of that: the job placer reads every worker's region from its node offer, not only the requester's own
    // one. An official worker Network lists in the job's region serves it, the inventory silent on region; the offers
    // unreadable rent nothing.
    for (const c of [
        { name: 'an official worker in the job\'s region by its node offer serves the job, the inventory silent on region: no rental', region: 'eu', rented: false },
        { name: 'control: an official worker outside the job\'s region by its node offer does not serve it: rental', region: 'us', rented: true },
        { name: 'node offers that cannot be read rent nothing for a job naming a region', fails: true, rented: false },
    ]) {
        const t = await testDb();
        try {
            const W = ids.newId('device'), requester = ids.newId('user');
            const bought = [];
            const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER, job_pool: 'p',
                inventory: { [W]: { pool: 'p', ram_mb: 4096, hourly: 0.02, currency: 'USD' } },
                pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 2 } },
                providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
            const adapters = { hetzner: {
                quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 }],
                provision: async () => { bought.push('hetzner'); return { id: 'remote-1' }; },
                health: async () => ({ state: 'running' }), release: async () => {},
            } };
            const desks = { enabled: true, hosts: async () => [{ ...host(W, 'first-party'), free_ram_mb: 4096 }] };
            const nodeOffers = async () => {
                if (c.fails) throw Object.assign(new Error('Network answered HTTP 503'), { code: 'run.dispatch.no_offers', retryable: true });
                return [{ offer_id: 'off_' + W, kind: 'node', node_id: W, trust: 'first-party', region: c.region, capabilities: ['worker:browser'], health: { status: 'up' } }];
            };
            await t.db.query(`INSERT INTO run_jobs (id, project_id, requester, idempotency_key, class, job, ttl_ms, state, created_at, updated_at)
                VALUES ($1, 'proj_1', $2, 'idem-official', 'browser', $3, 3600000, 'queued', $4, $4)`,
            [ids.newId('job'), 'user:' + requester, JSON.stringify({ requirements: { kind: 'run.browser', mobility: 'job', latency_class: 'background', objective: 'balanced', region: 'eu', trust: ['first-party'] } }), now - 60000]);
            await createBroker({ db: t.db, config, adapters, desks, nodeOffers, choices: createPlacementChoices({ db: t.db, now: () => now }), now: () => now, log: { warn() {} } }).tick();
            if (bought.length !== (c.rented ? 1 : 0)) wrong.push(`${c.name}: rented ${bought.length}`);
            else console.log('ok -', c.name);
        } catch (e) { wrong.push(`${c.name}: ${e.message}`); } finally { await t.close(); }
    }

    assert.deepEqual(wrong, [], 'every scenario rents exactly when the waiting person could use the rental');
    console.log('autoscaler counts only demand and capacity the waiting person can use: passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
