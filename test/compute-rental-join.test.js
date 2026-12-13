'use strict';
/**
 * A rented machine joins as the compute owner's (plan S12, 12-13). For an adapter that joins (the four sandbox providers),
 * Run asks Bot for a single-use join code per rental and passes it as the machine's environment; with no code it rents
 * nothing (the provider is never asked) and the rental is released. Adapters that do not join are unchanged. Baseten is
 * quote-only until its environment field is confirmed; Daytona, E2B and Fly carry the code in their own field.
 */
const assert = require('node:assert/strict');
const { testDb } = require('./helpers/db');
const { createBroker } = require('../server/compute/broker');
const { createSandboxProviders } = require('../server/compute/sandbox-providers');

(async () => {
    const t = await testDb();
    const time = Date.UTC(2026, 11, 13);
    const q = { provider: 'fly', id: 'fly-1', hourly: 0.1, currency: 'USD', ram_mb: 2048, gpu_mb: 0, tier: 'partner', region: 'iad', setup: 0, billing_seconds: 1, expires_at: time + 60000 };
    const config = { compute: { enabled: true, dry_run: false, owner: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ', operators: [],
        pools: { browsers: { kind: 'browser', currency: 'USD', providers: ['fly'], min_warm: 0, strategy: 'automatic' } }, inventory: {},
        providers: { fly: { enabled: true, key: 'test-only', monthly_cap: '10', session_cap: '1', max_concurrent: 2, allowed_kinds: ['browser'], image: 'ghcr.io/openvibers/link-worker:0.94.0', costs_bounded: true, extra_hourly: '0', currency: 'USD', price_id: 'fly-1', region: 'iad' } } } };
    const asked = [];
    const adapters = { fly: { joins: true, quote: async () => [q], provision: async (_q, o) => { asked.push(o); return { id: 'm-1' }; }, health: async () => ({ deleted: false }), release: async () => {} } };
    const pairings = [];
    let answer = (owner, id) => ({ code: 'ABCD-1234', pairing_id: 'pair_X', network_url: 'https://openvibe.network', expires_at: 'soon', owner, id });
    const desks = { enabled: true, hosts: async () => [], rentalPairing: async (owner, id) => { pairings.push([owner, id]); return answer(owner, id); } };
    const broker = createBroker({ db: t.db, config, desks, adapters, now: () => time });
    try {
        const ok = await broker.provision('browsers', q);
        assert.ok(ok.rental, JSON.stringify(ok));
        assert.deepEqual(pairings[0], [config.compute.owner, ok.rental], 'a code for the compute owner, for this rental');
        assert.deepEqual(asked[0].env, { OV_NETWORK_URL: 'https://openvibe.network', OV_PAIRING_ID: 'pair_X', OV_PAIRING_CODE: 'ABCD-1234', OV_RENTAL_ID: ok.rental }, 'the machine\'s environment');
        assert.equal(asked[0].label, ok.rental);

        answer = () => null;
        const none = await broker.provision('browsers', q);
        assert.match(none.reason, /no join code/);
        assert.equal(asked.length, 1, 'no code: the provider is never asked');
        const row = await t.db.maybe("SELECT state FROM run_compute_rentals WHERE last_error LIKE 'no join code%'");
        assert.equal(row.state, 'released', 'and nothing stays reserved');

        // An adapter that does not join provisions as before, with no environment.
        delete adapters.fly.joins;
        answer = (owner, id) => ({ code: 'X', pairing_id: 'p', network_url: 'n', owner, id });
        const plain = await broker.provision('browsers', q);
        assert.ok(plain.rental, JSON.stringify(plain));
        assert.equal(asked.at(-1).env, undefined);
    } finally { await t.close(); }

    // The adapters: each provider's own field, and Baseten quote-only.
    const now = Date.UTC(2026, 11, 13), calls = [], cfg = { providers: {} };
    for (const name of ['baseten', 'daytona', 'e2b', 'fly']) cfg.providers[name] = { key: 'fake-key', project: 'app', price_id: name, region: 'us', image: 'img' };
    const prices = async () => Object.keys(cfg.providers).map((provider) => ({ id: provider, provider, region: 'us', hourly: 0.1, ram_mb: 4096, cpu: 2, expires_at: now + 60000 }));
    const sandbox = createSandboxProviders({ config: cfg, now: () => now, prices, fetchImpl: async (url, opts) => { calls.push({ url, ...opts }); return { ok: true, status: 200, json: async () => ({ id: 'remote', sandboxID: 'remote', cpuCount: 2, memoryMB: 4096 }) }; } });
    const env = { OV_RENTAL_ID: 'ov-test', OV_PAIRING_CODE: 'C' };
    assert.equal(sandbox.fly.joins, true);
    const [bq] = await sandbox.baseten.quote();
    assert.equal(bq.provisionable, false, 'Baseten: quote only until its machines can take the code');
    for (const [name, field] of [['daytona', (b) => b.env], ['e2b', (b) => b.envVars], ['fly', (b) => b.config.env]]) {
        const [qq] = await sandbox[name].quote();
        await sandbox[name].provision(qq, { label: 'ov-test', image: 'img', runtime_ms: 120000, env });
        assert.deepEqual(field(JSON.parse(calls.at(-1).body)), env, `${name} carries the code in its own field`);
    }
    console.log('rental join: a single-use code per rental as the machine\'s environment; none, nothing rented; Baseten quote-only');
})().catch((e) => { console.error(e); process.exitCode = 1; });
