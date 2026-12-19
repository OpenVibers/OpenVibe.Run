'use strict';

const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { createBroker } = require('../server/compute/broker');

const POOL = 'fixture-browsers';
const OWNER = 'fixture-owner';
const CLOCK_UTC = Date.UTC(2026, 11, 19);
const SIZES = [1, 8, 32];

function fixture(size) {
    const hosts = Array.from({ length: size }, (_, i) => ({
        machine_id: `fixture-${i + 1}`, trust: 'first-party', online: true, free: 4, max_browser_desks: 4,
    }));
    const inventory = Object.fromEntries(hosts.map(({ machine_id }, i) => [machine_id, {
        pool: POOL, tier: 'dedicated', region: 'fixture-region', ram_mb: 8192,
        hourly: 0.01, currency: 'USD', latency_ms: size - i,
    }]));
    let selectionRecords = 0;
    let quoteReads = 0;
    let forbiddenCalls = 0;
    function forbidden() {
        forbiddenCalls++;
        throw new Error('the synthetic benchmark has no network, provider writes, pairing or durable DB');
    }
    const reads = new Set([
        "SELECT * FROM run_compute_rentals WHERE state <> 'released'",
        "SELECT machine, count(*)::int AS n FROM run_sessions WHERE state IN ('running','starting') AND machine IS NOT NULL GROUP BY machine",
        "SELECT node_id,count(*)::int AS n FROM run_jobs WHERE state IN ('placed','running') GROUP BY node_id",
    ]);
    const db = {
        async maybe(sql, args) {
            assert.equal(sql, 'SELECT * FROM run_compute_pools WHERE id=$1');
            assert.deepEqual(args, [POOL]);
            return null;
        },
        async many(sql) {
            assert.ok(reads.has(sql), 'only placement observation reads are modeled');
            return [];
        },
        async query(sql, args) {
            assert.match(sql, /^INSERT INTO run_compute_pools .* ON CONFLICT /);
            assert.deepEqual(args, [POOL, 'fastest', hosts.at(-1)?.machine_id, 'dedicated']);
            selectionRecords++;
        },
        value: forbidden,
        tx: forbidden,
    };
    const quote = {
        provider: 'fixture', id: 'quote-1', hourly: 0.01, currency: 'USD',
        ram_mb: 2048, billing_seconds: 1, expires_at: CLOCK_UTC + 60000,
    };
    const broker = createBroker({
        db, now: () => CLOCK_UTC, fetchImpl: forbidden,
        config: { compute: {
            enabled: false, dry_run: true, inventory, providers: {},
            pools: { [POOL]: { kind: 'browser', currency: 'USD', strategy: 'fastest', providers: ['fixture'] } },
        } },
        desks: { rentalPairing: forbidden },
        adapters: { fixture: {
            joins: true,
            async quote() { quoteReads++; return [quote]; },
            provision: forbidden, release: forbidden, health: forbidden,
        } },
    });
    const row = {
        owner: OWNER, kind: 'browser', compute_pool: POOL,
        requirements: { trust: ['first-party'], region: 'fixture-region' },
    };
    return { broker, hosts, row, quote, selectionRecords: () => selectionRecords,
        quoteReads: () => quoteReads, forbiddenCalls: () => forbiddenCalls };
}

async function sample(operation, verify, clock, samples, warmup) {
    for (let i = 0; i < warmup; i++) verify(await operation());
    const elapsed = [];
    for (let i = 0; i < samples; i++) {
        const start = clock();
        const result = await operation();
        const duration = clock() - start;
        assert.ok(Number.isFinite(duration) && duration >= 0, 'elapsed time is monotonic');
        verify(result);
        elapsed.push(duration);
    }
    elapsed.sort((a, b) => a - b);
    return { p50_ms: elapsed[Math.ceil(samples * 0.50) - 1], p95_ms: elapsed[Math.ceil(samples * 0.95) - 1] };
}

async function run({ samples = 200, warmup = 20, clock = () => performance.now() } = {}) {
    assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 1000, 'samples must be 1–1000');
    assert.ok(Number.isInteger(warmup) && warmup >= 0 && warmup <= 100, 'warmup must be 0–100');
    const measurements = [];
    for (const count of SIZES) {
        const f = fixture(count);
        const times = await sample(() => f.broker.decide(f.row, f.hosts), (d) => {
            assert.equal(d.selected, f.hosts.at(-1).machine_id);
            assert.equal(d.rejected.length, 0);
        }, clock, samples, warmup);
        assert.equal(f.selectionRecords(), samples + warmup);
        assert.equal(f.quoteReads(), 0);
        assert.equal(f.forbiddenCalls(), 0);
        measurements.push({ case: 'authorized-placement', hosts: count, ...times });
    }
    const r = fixture(0);
    const quote = await sample(() => r.broker.quotes(POOL), (v) => {
        assert.deepEqual(v, [{ provider: 'fixture', quotes: [r.quote] }]);
    }, clock, samples, warmup);
    const dryRun = await sample(() => r.broker.provision(POOL, r.quote), (v) => {
        assert.deepEqual(v, { dry_run: true, provider: 'fixture', quote: 'quote-1', hourly: 0.01, currency: 'USD' });
    }, clock, samples, warmup);
    assert.equal(r.quoteReads(), samples + warmup, 'the dry-run decision does not consult the adapter');
    assert.equal(r.selectionRecords(), 0, 'quote and dry-run paths do not write a selection');
    assert.equal(r.forbiddenCalls(), 0, 'no forbidden operation was attempted');
    measurements.push({ case: 'mock-quote', ...quote }, { case: 'dry-run-decision', ...dryRun });
    return { scope: 'synthetic in-memory only', node: process.version, samples, warmup, measurements,
        durable_db_writes: 0, external_requests: 0, provider_mutations: 0, pairing_calls: 0 };
}

if (require.main === module) run().then((v) => console.log(JSON.stringify(v, null, 2))).catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
module.exports = { run };
