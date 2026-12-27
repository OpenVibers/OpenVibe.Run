'use strict';
// E2 end-to-end (item 108): the intended sandbox providers (E2B, Daytona, Fly) provision through their
// real HTTP shapes with the join code as environment, Baseten stays quote-only, and the broker tick takes
// a pool from zero waiting sessions to a provisioned, bound, busy, idle, released and settled rental.
// Plus the per-person desk-hour cost report's allocation over seeded rows.
const assert = require('node:assert/strict');
const { testDb } = require('./helpers/db');
const { createBroker } = require('../server/compute/broker');
const { createSandboxProviders } = require('../server/compute/sandbox-providers');

(async () => {
    let time = Date.UTC(2026, 10, 8, 12, 0, 0);
    const now = () => time;
    const calls = [];
    let e2bDeleted = false;
    const json = (status, obj) => ({ ok: status < 300, status, json: async () => obj });
    async function fakeFetch(url, init = {}) {
        const u = String(url);
        const method = init.method || 'GET';
        calls.push({ url: u, method, body: init.body ? JSON.parse(init.body) : null });
        if (u.startsWith('https://api.e2b.app/templates/')) return json(200, { cpuCount: 2, memoryMB: 4096 });
        if (u === 'https://api.e2b.app/sandboxes' && method === 'POST') return json(201, { sandboxID: 'e2b-remote-1' });
        if (u.startsWith('https://api.e2b.app/sandboxes/')) {
            if (method === 'DELETE') return json(204, {});
            return e2bDeleted ? json(404, {}) : json(200, { sandboxID: 'e2b-remote-1', state: 'running' });
        }
        if (u.startsWith('https://app.daytona.io/api/sandbox')) {
            if (method === 'POST') return json(200, { id: 'dt-1' });
            if (method === 'DELETE') return json(204, {});
            return json(404, {});
        }
        if (u.includes('api.machines.dev')) {
            if (method === 'POST') return json(201, { id: 'ma-1' });
            if (method === 'DELETE') return json(200, {});
            return json(404, {});
        }
        throw new Error('unexpected provider url: ' + u);
    }
    const far = Date.UTC(2027, 0, 1);
    const priceRow = (provider, region) => ({ id: provider + '-price', provider, region, hourly: 0.5, currency: 'USD', ram_mb: 4096, cpu: 2, gpu_mb: 0, disk_gb: 10, tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: far });
    const prices = async () => [priceRow('e2b', 'ue1'), priceRow('daytona', 'eu-central-1'), priceRow('fly', 'iad'), priceRow('baseten', 'us')];
    const providersCfg = {
        e2b: { key: 'e2b-key', image: 'run-desk-template', price_id: 'e2b-price', region: 'ue1', monthly_cap: '50', currency: 'USD', costs_bounded: true, extra_hourly: '0' },
        daytona: { key: 'dt-key', image: 'run-snapshot', price_id: 'daytona-price', region: 'eu-central-1', monthly_cap: '50', currency: 'USD', costs_bounded: true, extra_hourly: '0' },
        fly: { key: 'fly-key', image: 'run-desk', price_id: 'fly-price', region: 'iad', project: 'ov-run', monthly_cap: '50', currency: 'USD', costs_bounded: true, extra_hourly: '0' },
        baseten: { key: 'bt-key', image: 'img', price_id: 'baseten-price', region: 'us', monthly_cap: '50', currency: 'USD', costs_bounded: true, extra_hourly: '0' },
    };
    const adapters = createSandboxProviders({ config: { providers: providersCfg }, fetchImpl: fakeFetch, now, prices });
    const quote = (provider, region) => ({ id: provider + '-price', provider, region, hourly: 0.5, currency: 'USD', ram_mb: 4096, cpu: 2, gpu_mb: 0 });
    const lastCall = (frag) => calls.filter((c) => c.url.includes(frag)).at(-1);

    // ── intended-provider wire shapes ──
    console.log('intended providers: e2b, daytona and fly provision with the join env; baseten quote-only');
    assert.equal((await adapters.e2b.provision(quote('e2b', 'ue1'), { label: 'ov-e2b', image: 'run-desk-template', runtime_ms: 3600000, env: { OV_PAIRING_CODE: 'JOIN42', OV_RENTAL_ID: 'ov-e2b' } })).id, 'e2b-remote-1');
    assert.equal(lastCall('api.e2b.app/sandboxes').body.templateID, 'run-desk-template');
    assert.equal(lastCall('api.e2b.app/sandboxes').body.envVars.OV_PAIRING_CODE, 'JOIN42');
    assert.equal(lastCall('api.e2b.app/sandboxes').body.metadata.name, 'ov-e2b');

    assert.equal((await adapters.daytona.provision(quote('daytona', 'eu-central-1'), { label: 'ov-dt', image: 'run-snapshot', runtime_ms: 3600000, env: { OV_PAIRING_CODE: 'JOIN42' } })).id, 'dt-1');
    assert.equal(lastCall('app.daytona.io').body.snapshot, 'run-snapshot');
    assert.equal(lastCall('app.daytona.io').body.env.OV_PAIRING_CODE, 'JOIN42');
    assert.equal(lastCall('app.daytona.io').body.public, false);

    assert.equal((await adapters.fly.provision(quote('fly', 'iad'), { label: 'ov-fly', image: 'run-desk', runtime_ms: 3600000, env: { OV_PAIRING_CODE: 'JOIN42' } })).id, 'ma-1');
    assert.match(lastCall('api.machines.dev').url, /\/apps\/ov-run\/machines$/);
    assert.equal(lastCall('api.machines.dev').body.config.image, 'run-desk');
    assert.equal(lastCall('api.machines.dev').body.config.auto_destroy, true);
    assert.equal(lastCall('api.machines.dev').body.config.env.OV_PAIRING_CODE, 'JOIN42');

    const btQuotes = await adapters.baseten.quote();
    assert.ok(btQuotes.length >= 1 && btQuotes.every((q) => q.provisionable === false && /join code/.test(q.reason)), 'baseten stays quote-only');
    e2bDeleted = true;
    assert.equal((await adapters.e2b.health('e2b-remote-1')).deleted, true, 'a 404 health answer reads as deleted');
    e2bDeleted = false;

    // ── broker tick: zero → provision → bind → busy → idle → release → settled ──
    console.log('broker tick E2E: scale from zero through the e2b adapter to a settled release');
    const t = await testDb();
    try {
        const config = { compute: { enabled: true, dry_run: false, owner: 'alice',
            pools: { browsers: { kind: 'browser', currency: 'USD', providers: ['e2b'], min_warm: 0, strategy: 'automatic' } },
            inventory: {}, providers: { e2b: providersCfg.e2b } } };
        let boundName = null;
        const desks = {
            enabled: true,
            hosts: async () => boundName ? [{ machine_id: 'bot-1', name: boundName, trust: 'user-owned', online: true, free: 2, max_browser_desks: 2 }] : [],
            rentalPairing: async (_owner, rentalId) => ({ network_url: 'https://openvibe.network', pairing_id: 'pair-1', code: 'JOIN42', rental_id: rentalId }),
        };
        const broker = createBroker({ db: t.db, config, desks, adapters: createSandboxProviders({ config: { providers: providersCfg }, fetchImpl: fakeFetch, now, prices }), now });
        await t.db.query("INSERT INTO run_sessions (id,owner,kind,state,width,height,ttl_s,idle_s,request_digest,created_at,updated_at,compute_pool) VALUES ('ses_wait','user:alice','browser','placing',1280,720,900,60,'wait',$1,$1,'browsers')", [time - 120000]); // queued past the pool's wait target

        await broker.tick();
        const rental = (await t.db.many('SELECT * FROM run_compute_rentals'))[0];
        assert.ok(rental, 'a waiting session at zero provisioned a rental');
        assert.equal(rental.provider, 'e2b');
        assert.equal(rental.state, 'starting');
        assert.equal(rental.remote_id, 'e2b-remote-1');
        const provCall = calls.filter((c) => c.method === 'POST' && c.url === 'https://api.e2b.app/sandboxes').at(-1);
        assert.equal(provCall.body.envVars.OV_PAIRING_CODE, 'JOIN42', 'the join code reached the machine as environment');
        assert.equal(provCall.body.envVars.OV_RENTAL_ID, rental.id);

        boundName = rental.id;
        await broker.tick();
        assert.equal((await t.db.maybe('SELECT state,machine FROM run_compute_rentals WHERE id=$1', [rental.id])).state, 'running', 'the labelled own machine bound the rental');
        assert.equal((await t.db.maybe('SELECT machine FROM run_compute_rentals WHERE id=$1', [rental.id])).machine, 'bot-1');

        await t.db.query("UPDATE run_sessions SET state='running',machine='bot-1',started_at=$1 WHERE id='ses_wait'", [time]);
        await broker.tick();
        assert.equal((await t.db.maybe('SELECT state FROM run_compute_rentals WHERE id=$1', [rental.id])).state, 'running', 'a busy rental is not scaled away');

        time += 61 * 60000;
        await t.db.query("UPDATE run_sessions SET state='ended',ended_at=$1 WHERE id='ses_wait'", [time]);
        for (let i = 0; i < 4; i++) {
            await broker.tick();
            const s = (await t.db.maybe('SELECT state FROM run_compute_rentals WHERE id=$1', [rental.id])).state;
            if (s === 'releasing' || s === 'released') break;
        }
        const mid = await t.db.maybe('SELECT state FROM run_compute_rentals WHERE id=$1', [rental.id]);
        assert.equal(mid.state, 'releasing', 'idle at min_warm 0 drains to release');
        assert.ok(calls.some((c) => c.method === 'DELETE' && c.url === 'https://api.e2b.app/sandboxes/e2b-remote-1'), 'the provider delete was called');

        e2bDeleted = true;
        await broker.tick();
        const doneRental = await t.db.maybe('SELECT state,spent_micros FROM run_compute_rentals WHERE id=$1', [rental.id]);
        assert.equal(doneRental.state, 'released');
        assert.equal(String(doneRental.spent_micros), String(Math.ceil(3660 * 500000 / 3600)), '61 minutes billed at $0.50/h, to the second');
        const charges = await t.db.many('SELECT * FROM run_compute_charges WHERE rental=$1', [rental.id]);
        assert.equal(charges.length, 1);
        assert.equal(String(charges[0].amount_micros), String(doneRental.spent_micros));
        const journal = await broker.status();
        assert.ok(journal.journal.some((j) => j.event === 'release.confirmed' && j.rental === rental.id));
        assert.equal(journal.pools[0].min_warm, 0);
    } finally { await t.close(); }

    // ── per-user desk-hour cost report ──
    console.log('user report: desk hours per person, settled rental cost allocated by desk time, idle unattributed');
    const t2 = await testDb();
    try {
        const F = Date.UTC(2026, 10, 1, 0, 0, 0), H = 3600000;
        const broker = createBroker({ db: t2.db, config: { compute: { enabled: true, dry_run: true, owner: 'alice', pools: {}, inventory: {}, providers: {} } }, desks: { enabled: false, hosts: async () => [] }, adapters: {}, now: () => F + 3 * H });
        const insertRental = async (id, machine, lifeMs, settled) => {
            await t2.db.query(`INSERT INTO run_compute_rentals (id,pool,provider,remote_id,machine,state,month,currency,hourly_micros,reserved_micros,spent_micros,quote,created_at,deadline,released_at) VALUES ($1,'browsers','e2b','rem','${machine}','released','2026-11','USD',1000000,0,$2,'{}',$3,$4,$4)`, [id, settled, F, F + lifeMs]);
            await t2.db.query("INSERT INTO run_compute_charges (rental,month,amount_micros) VALUES ($1,'2026-11',$2)", [id, settled]);
        };
        await insertRental('rent_a', 'bot-1', 2 * H, 2000000);
        await insertRental('rent_idle', 'bot-2', 1 * H, 1000000);
        const insertSession = async (id, owner, machine, startMs, endMs) => {
            await t2.db.query(`INSERT INTO run_sessions (id,owner,kind,state,width,height,ttl_s,idle_s,request_digest,created_at,updated_at,started_at,ended_at,machine) VALUES ($1,$2,'browser','ended',1280,720,86400,86400,'r',$3,$3,$3,$4,$5)`, [id, owner, startMs, endMs, machine]);
        };
        await insertSession('ses_alice', 'user:alice', 'bot-1', F, F + 2 * H);
        await insertSession('ses_bob', 'user:bob', 'bot-1', F, F + 1 * H);
        await insertSession('ses_old', 'user:alice', 'bot-1', F - 48 * H, F - 47 * H);   // outside the window

        const report = await broker.userReport({ from: F, to: F + 2 * H });
        const alice = report.users.find((u) => u.owner === 'alice');
        const bob = report.users.find((u) => u.owner === 'bob');
        assert.equal(report.users.length, 2);
        assert.equal(alice.sessions, 1);
        assert.equal(alice.desk_hours, 2);
        assert.equal(bob.desk_hours, 1);
        assert.equal(alice.rental_cost_micros, '1333333', 'two thirds of the settled $2.00');
        assert.equal(bob.rental_cost_micros, '666667', 'rounding dust goes to the last share so allocations sum exactly');
        assert.equal(report.totals.unattributed_rental_micros, '1000000', 'the idle machine\'s settled hour is nobody\'s desk cost');
        assert.equal(report.totals.desk_hours, 3);

        await assert.rejects(broker.userReport({ from: F + 2 * H, to: F }), (e) => e.status === 422 && e.code === 'run.compute.report_range');
        await assert.rejects(broker.userReport({ from: 'x', to: F }), (e) => e.code === 'run.compute.report_range');
        await assert.rejects(broker.userReport({ from: F + 0.5, to: F + H }), (e) => e.code === 'run.compute.report_range', 'fractional ms is a 422, not a BigInt throw');

        // FIX round 2: overlapping desks share one busy union (idle is not erased), and a rental that
        // never bound still reports its settled cost as unattributed instead of vanishing.
        const G = F + 10 * H;
        await insertSession('ses_ov_a', 'user:alice', 'bot-4', G, G + H / 2);
        await insertSession('ses_ov_b', 'user:bob', 'bot-4', G, G + H / 2);
        await t2.db.query(`INSERT INTO run_compute_rentals (id,pool,provider,remote_id,machine,state,month,currency,hourly_micros,reserved_micros,spent_micros,quote,created_at,deadline,released_at) VALUES ('rent_ov','browsers','e2b','rem','bot-4','released','2026-11','USD',1000000,0,1000000,'{}',$1,$2,$2)`, [G, G + H]);
        await t2.db.query("INSERT INTO run_compute_charges (rental,month,amount_micros) VALUES ('rent_ov','2026-11',1000000)");
        await t2.db.query(`INSERT INTO run_compute_rentals (id,pool,provider,remote_id,machine,state,month,currency,hourly_micros,reserved_micros,spent_micros,quote,created_at,deadline,released_at) VALUES ('rent_nb','browsers','e2b','rem',NULL,'released','2026-11','USD',1000000,0,400000,'{}',$1,$2,$2)`, [G, G + H]);
        await t2.db.query("INSERT INTO run_compute_charges (rental,month,amount_micros) VALUES ('rent_nb','2026-11',400000)");
        const report3 = await broker.userReport({ from: G, to: G + 2 * H });
        const alice3 = report3.users.find((u) => u.owner === 'alice');
        const bob3 = report3.users.find((u) => u.owner === 'bob');
        assert.equal(alice3.rental_cost_micros, '250000', 'overlapping desks split the used half: ' + alice3.rental_cost_micros);
        assert.equal(bob3.rental_cost_micros, '250000');
        assert.equal(report3.totals.unattributed_rental_micros, '900000', 'idle half of rent_ov (500000) + whole never-bound rent_nb (400000)');

        // FIX round: idle time on a used machine is unattributed (not spread), non-USD never mixes into
        // USD, and a rental with garbage timestamps is skipped, not fatal.
        await insertSession('ses_eur', 'user:alice', 'bot-3', F, F + H / 2);
        await t2.db.query(`INSERT INTO run_compute_rentals (id,pool,provider,remote_id,machine,state,month,currency,hourly_micros,reserved_micros,spent_micros,quote,created_at,deadline,released_at) VALUES ('rent_eur','browsers','e2b','rem','bot-3','released','2026-11','EUR',1000000,0,900000,'{}',$1,$2,$2)`, [F, F + H]);
        await t2.db.query("INSERT INTO run_compute_charges (rental,month,amount_micros) VALUES ('rent_eur','2026-11',900000)");
        await t2.db.query(`INSERT INTO run_compute_rentals (id,pool,provider,remote_id,machine,state,month,currency,hourly_micros,reserved_micros,spent_micros,quote,created_at,deadline,released_at) VALUES ('rent_bad','browsers','e2b','rem','bot-9','released','2026-11','USD',1000000,0,100,'{}',-50,0,NULL)`);
        await t2.db.query("INSERT INTO run_compute_charges (rental,month,amount_micros) VALUES ('rent_bad','2026-11',100)");
        const report2 = await broker.userReport({ from: F, to: F + 2 * H });
        const alice2 = report2.users.find((u) => u.owner === 'alice');
        assert.equal(alice2.rental_cost_micros, '1333333', 'USD allocation unchanged by the EUR rental');
        assert.equal(alice2.rental_cost_by_currency.EUR, '450000', 'EUR used half allocated in EUR micros, kept separate: ' + JSON.stringify(alice2.rental_cost_by_currency));
        assert.equal(report2.totals.unattributed_by_currency.EUR, '450000', 'the idle half of the EUR hour stays unattributed, not spread to alice');
        assert.equal(report2.totals.unattributed_rental_micros, '1000000', 'backwards-timestamp rental contributes nothing and does not throw');
    } finally { await t2.close(); }

    console.log('compute-intended-provider: adapters, tick E2E zero-to-settled, and the desk-hour report passed');
})().catch((e) => { console.error(e); process.exit(1); });
