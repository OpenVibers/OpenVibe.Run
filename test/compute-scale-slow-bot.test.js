'use strict';
// The autoscaler reads each overdue person's machines from Bot (server/compute/broker.js eligibleCapacity()). It does
// that inside the one compute tick that also stops rentals at their deadline and at the monthly cap, and a provider bills
// until Run deletes the machine: only five minutes past the deadline are reserved. A Bot that is slow or does not answer
// (each desk-hosts call may wait 35 s) must therefore cost the tick about one call, not one call per waiting person.
// A person not asked this pass is left out of this pass's demand, as any unread view is: an error never rents.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { testDb } = require('./helpers/db');
const { createBroker } = require('../server/compute/broker');
const { createPlacementChoices } = require('../server/placement-choices');

(async () => {
    const start = Date.UTC(2026, 11, 22);
    const OWNER = ids.newId('user');
    // The waiting people chose community machines: a rental joins as the compute owner's machine, which Bot shows them as
    // community by default, so only then can it serve them (compute-scale-person-choice.test.js covers the choice).
    const optIn = (db, ...who) => Promise.all(who.map((p) => db.query('INSERT INTO run_placement_choices (subject, community, updated_at) VALUES ($1, true, $2)', [p, start])));
    const scenarios = [
        // Bot does not answer: every call ends at the client's 35 s timeout with a retryable error.
        { name: 'a Bot that does not answer is asked once a pass, not once per waiting person', delay: 35000, fail: true, maxCalls: 1, maxElapsed: 35000, rents: false },
        // Bot answers, slowly: the pass stops asking once it has spent its time; those it read still count.
        { name: 'a slow Bot is asked only until the pass has spent its time', delay: 20000, maxCalls: 2, maxElapsed: 40000, rents: true },
        // A person Bot refuses (4xx, not retryable) is left out alone; the others are still asked.
        { name: 'one person refused by Bot does not stop the others being asked', delay: 0, refuseFirst: true, maxCalls: 10, minCalls: 10, maxElapsed: 0, rents: true },
        // Control: a quick Bot is asked for every overdue person.
        { name: 'a quick Bot is asked for every overdue person', delay: 0, maxCalls: 10, minCalls: 10, maxElapsed: 0, rents: true },
        // Review point 3 (ae2289e6): people not asked this pass are not overdue demand, even when the pool rents at once.
        { name: 'people not asked this pass rent nothing at a zero wait target', delay: 35000, fail: true, target: 0, maxCalls: 1, maxElapsed: 35000, rents: false },
        // Review point 5 (ae2289e6): the budget and Bot's failure hold for the whole pass, not per pool. Nine pools with
        // one overdue person each must not wait out nine 35 s timeouts before the next deadline check.
        { name: 'a Bot that does not answer is asked once a pass across nine pools', pools: 9, delay: 35000, fail: true, maxCalls: 1, maxElapsed: 35000, rents: false },
        { name: 'a slow Bot is asked only until the pass, all pools together, has spent its time', pools: 9, delay: 20000, maxCalls: 2, maxElapsed: 40000, rents: true },
        { name: 'control: a quick Bot is asked for the overdue person of each of nine pools', pools: 9, delay: 0, maxCalls: 9, minCalls: 9, maxElapsed: 0, rents: true },
    ];
    const wrong = [];
    for (const s of scenarios) {
        const t = await testDb();
        let clock = start;
        const now = () => clock;
        const created = [];
        const people = Array.from({ length: s.pools ? s.pools : 10 }, () => ids.newId('user'));
        const poolIds = s.pools ? people.map((_, i) => 'p' + i) : ['p'];
        const pool = { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 2, ...(s.target != null ? { target_wait_ms: s.target } : {}) };
        const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER, inventory: {},
            pools: Object.fromEntries(poolIds.map((id) => [id, { ...pool }])),
            providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
        let n = 0;
        const adapters = { hetzner: {
            quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: clock + 3600000 }],
            provision: async () => { created.push('hetzner'); return { id: 'remote-' + (++n) }; },
            health: async () => ({ state: 'running' }), release: async () => {},
        } };
        let calls = 0;
        const desks = { enabled: true, hosts: async (subject) => {
            if (String(subject).replace(/^user:/, '') === OWNER) return [];
            calls++;
            clock += s.delay;
            if (s.fail) throw Object.assign(new Error('Bot did not answer (timeout)'), { code: 'run.session.bot_unavailable', retryable: true });
            if (s.refuseFirst && calls === 1) throw Object.assign(new Error('Bot answered HTTP 403'), { code: 'bot.forbidden', retryable: false });
            return [];
        } };
        try {
            await optIn(t.db, ...people);
            let i = 0;
            for (const person of people) {
                await t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool)
                    VALUES ($1, $2, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $3, $3, $4)`, ['ses_wait' + i, 'user:' + person, start - 120000 + i, poolIds[s.pools ? i : 0]]);
                i++;
            }
            const broker = createBroker({ db: t.db, config, adapters, desks, choices: createPlacementChoices({ db: t.db, now }), now, log: { warn() {} } });
            await broker.tick();
            const elapsed = clock - start;
            const problems = [];
            if (calls > s.maxCalls || (s.minCalls != null && calls < s.minCalls)) problems.push(`asked Bot ${calls} times`);
            if (elapsed > s.maxElapsed) problems.push(`the tick waited ${elapsed / 1000} s on Bot`);
            if ((created.length > 0) !== s.rents) problems.push(`rented ${created.length}`);
            if (problems.length) wrong.push(`${s.name}: ${problems.join(', ')}`);
            else console.log('ok -', s.name);
        } finally { await t.close(); }
    }

    // Review point 5 (5456888b): two people in the first pool whose machines take 20 s each to read use up every pass's
    // budget if the pass always asks in pool order; the later pool's overdue person is then never asked and never gets
    // the rental its quote offers. Whoever was asked least recently goes first, so the later pool's person is asked on
    // the next pass, and the slow pool's people are still asked too.
    {
        const t = await testDb();
        let clock = start;
        const now = () => clock;
        const slow = [ids.newId('user'), ids.newId('user')], late = ids.newId('user');
        const pool = { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 5 };
        const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER, inventory: {}, pools: { a: { ...pool }, b: { ...pool } },
            providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
        let n = 0;
        const adapters = { hetzner: {
            quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: clock + 3600000 }],
            provision: async () => ({ id: 'remote-' + (++n) }),
            health: async () => ({ state: 'running' }), release: async () => {},
        } };
        const asked = [];
        const desks = { enabled: true, hosts: async (subject) => {
            const who = String(subject).replace(/^user:/, '');
            if (who === OWNER) return [];
            asked.push(who);
            if (slow.includes(who)) clock += 20000;
            return [];
        } };
        try {
            const wait = (id, who, at, poolId) => t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool)
                VALUES ($1, $2, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $3, $3, $4)`, [id, 'user:' + who, at, poolId]);
            await optIn(t.db, ...slow, late);
            await wait('ses_slow0', slow[0], start - 120000, 'a');
            await wait('ses_slow1', slow[1], start - 110000, 'a');
            await wait('ses_late', late, start - 100000, 'b');
            const broker = createBroker({ db: t.db, config, adapters, desks, choices: createPlacementChoices({ db: t.db, now }), now, log: { warn() {} } });
            await broker.tick();
            const first = asked.length;
            await broker.tick();
            await broker.tick();
            const pools = (await t.db.many('SELECT pool FROM run_compute_rentals')).map((r) => r.pool);
            assert.ok(asked.includes(late), `the later pool's person is asked within three passes (asked: ${asked.length})`);
            assert.ok(pools.includes('b'), `the later pool rents for its overdue person (rentals in: ${pools.join(',') || 'none'})`);
            assert.ok(asked.lastIndexOf(slow[0]) >= first && asked.lastIndexOf(slow[1]) >= first, 'the slow pool\'s people are asked again too');
            assert.ok(clock - start <= 3 * 40000, 'each pass still stops asking once it has spent its time');
            console.log('ok - slow reads in one pool do not starve another pool\'s overdue person');
        } catch (e) { wrong.push('starvation across pools: ' + e.message); } finally { await t.close(); }
    }
    // Review (275de232), new spending regression: a pool's demand is what waits when that pool is counted and when its
    // rental is bought, not what waited before the pass read anyone's machines. The later (job) pool's only queued job is
    // cancelled while Bot is read for the earlier pool's person, or while the job pool's quotes are fetched: neither
    // may buy a rental at min_warm=0. Controls: the same passes with the job still queued do rent for it.
    for (const c of [
        { name: 'a job cancelled while an earlier pool\'s person is read rents nothing for it', cancel: 'read', jobRents: false },
        { name: 'a job cancelled while its pool\'s quotes are fetched rents nothing for it', cancel: 'quote', jobRents: false },
        { name: 'a session ended while its pool\'s quotes are fetched rents nothing for it', cancel: 'quote-session', jobRents: false, sessionPool: true },
        { name: 'control: a job still queued after the reads does rent', cancel: null, jobRents: true },
        // One free machine in the job pool and two queued jobs: the older holds the machine, the newer is the one a rental
        // is for. The older is cancelled during the read, so the machine serves the newer and nothing is bought for it.
        { name: 'a job cancelled during the read frees its machine for the next job: no rental', cancel: 'read', freeDesk: true, jobRents: false },
        { name: 'control: with both jobs still queued the second gets a rental', cancel: null, freeDesk: true, jobRents: true },
        // Review (ed301777): the same, but the older job is cancelled while the job pool's quotes are fetched. The newer
        // job still waits, yet the free machine now serves it, so the shortfall is counted again before the purchase.
        { name: 'a job cancelled while the quotes are fetched frees its machine for the next job: no rental', cancel: 'quote', freeDesk: true, jobRents: false },
        { name: 'control: a session still waiting after the quotes does rent', cancel: null, jobRents: true, sessionPool: true },
    ]) {
        const t = await testDb();
        const clock = start;
        const now = () => clock;
        const person = ids.newId('user'), requester = ids.newId('user');
        const pool = { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 2 };
        const desk = ids.newId('device');
        const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + OWNER, job_pool: 'b', pools: { a: { ...pool }, b: { ...pool } },
            inventory: c.freeDesk ? { [desk]: { pool: 'b', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' } } : {},
            providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
        const bought = [];
        let quoting = null;
        const adapters = { hetzner: {
            quote: async () => {
                if (quoting) await quoting();
                return [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: clock + 3600000 }];
            },
            provision: async (q, { label }) => { bought.push(label); return { id: 'remote-' + bought.length }; },
            health: async () => ({ state: 'running' }), release: async () => {},
        } };
        const job = ids.newId('job');
        const cancelJob = () => t.db.query("UPDATE run_jobs SET state='cancelled' WHERE id=$1", [job]);
        const desks = { enabled: true, hosts: async (subject) => {
            const who = String(subject).replace(/^user:/, '');
            if (who === OWNER) return c.freeDesk ? [{ machine_id: desk, trust: 'first-party', shared: true, online: true, free: 1, max_browser_desks: 2 }] : [];
            if (who === person && c.cancel === 'read') await cancelJob();
            return [];
        } };
        try {
            await optIn(t.db, person, requester);
            await t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool)
                VALUES ('ses_early', $1, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $2, $2, 'a')`, ['user:' + person, start - 120000]);
            if (c.sessionPool) {
                // The later pool holds a session instead of a job.
                await t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool)
                    VALUES ('ses_late', $1, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $2, $2, 'b')`, ['user:' + requester, start - 100000]);
            } else {
                await t.db.query(`INSERT INTO run_jobs (id, project_id, requester, idempotency_key, class, job, ttl_ms, state, created_at, updated_at)
                    VALUES ($3, 'proj_1', $1, 'idem-late', 'browser', '{}', 3600000, 'queued', $2, $2)`, ['user:' + requester, start - 100000, job]);
                if (c.freeDesk) await t.db.query(`INSERT INTO run_jobs (id, project_id, requester, idempotency_key, class, job, ttl_ms, state, created_at, updated_at)
                    VALUES ($3, 'proj_1', $1, 'idem-next', 'browser', '{}', 3600000, 'queued', $2, $2)`, ['user:' + requester, start - 90000, ids.newId('job')]);
            }
            let quotes = 0;
            // The second quote request is the later pool's (the earlier pool rents first).
            quoting = async () => {
                if (++quotes !== 2) return;
                if (c.cancel === 'quote') await cancelJob();
                if (c.cancel === 'quote-session') await t.db.query("UPDATE run_sessions SET state='ended' WHERE id='ses_late'");
            };
            const broker = createBroker({ db: t.db, config, adapters, desks, choices: createPlacementChoices({ db: t.db, now }), now, log: { warn() {} } });
            await broker.tick();
            const pools = (await t.db.many('SELECT pool FROM run_compute_rentals ORDER BY pool')).map((r) => r.pool);
            assert.deepEqual(pools, c.jobRents ? ['a', 'b'] : ['a'], `rentals by pool (provider asked ${bought.length} times)`);
            console.log('ok -', c.name);
        } catch (e) { wrong.push(`${c.name}: ${e.message}`); } finally { await t.close(); }
    }
    assert.deepEqual(wrong, [], 'a slow or silent Bot costs the compute tick about one call');
    console.log('the autoscaler bounds its Bot reads per pass: passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
