'use strict';

const assert = require('node:assert/strict');
const { run } = require('../scripts/bench-compute-placement');

(async () => {
    let calls = 0;
    let ticks = 0;
    const clock = () => {
        const mark = calls++;
        if (mark % 2) ticks += [3, 1, 2][Math.floor(mark / 2) % 3];
        return ticks;
    };
    const report = await run({ samples: 3, warmup: 1, clock });
    assert.equal(report.scope, 'synthetic in-memory only');
    assert.equal(report.samples, 3);
    assert.equal(report.warmup, 1);
    assert.deepEqual(report.measurements.map(({ case: name, hosts }) => [name, hosts]), [
        ['authorized-placement', 1], ['authorized-placement', 8], ['authorized-placement', 32],
        ['mock-quote', undefined], ['dry-run-decision', undefined],
    ]);
    assert.ok(report.measurements.every((m) => m.p50_ms === 2 && m.p95_ms === 3));
    for (const key of ['durable_db_writes', 'external_requests', 'provider_mutations', 'pairing_calls']) {
        assert.equal(report[key], 0, key);
    }
    await assert.rejects(run({ samples: 1001 }), /samples/);
    await assert.rejects(run({ warmup: 101 }), /warmup/);
    console.log('compute placement bench: bounded authorized fixtures, separate quote/dry run, zero external effects');
})().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
