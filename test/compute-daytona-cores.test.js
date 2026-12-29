'use strict';
// Exchange prices Daytona's computers by the core since 12-29 (cpu: null, cores: 1) and retired daytona-us-2x4 and
// daytona-eu-2x4. Run quotes a core row for exactly what it is, asks Daytona's API (sized in vCPUs) for the vCPU a core
// always holds, and answers a pin to a retired id with the id to choose instead. Nothing is rented: every provider call
// here is a fake that only records what would be sent.
const assert = require('node:assert/strict');
const { createSandboxProviders } = require('../server/compute/sandbox-providers');
(async () => {
    const now = () => Date.parse('2026-12-29T12:00:00Z');
    const dated = { checked_at: '2026-12-29T00:00:00Z', expires_at: Date.parse('2027-01-05T00:00:00Z'), source: 'https://www.daytona.com/pricing' };
    const core = (region) => ({ id: `daytona-${region}-1core-2gb`, provider: 'daytona', region, kind: 'cpu', cpu: null, cores: 1, ram_mb: 2048,
        gpu_mb: 0, currency: 'USD', hourly: .1332, per_second: .1332 / 3600, billing_seconds: 1, ...dated,
        note: '$0.1008/h a core + 2 × $0.0162/h a GB of memory = $0.1332/h. A core is 1 or 2 vCPUs, the provider does not say which.' });
    const book = [core('us'), core('eu'),
        { id: 'daytona-4090-ondemand', provider: 'daytona', kind: 'gpu', gpu_mb: 24576, currency: 'USD', hourly: .99, ...dated },
        { id: 'fly-iad-2x2', provider: 'fly', region: 'iad', kind: 'cpu', cpu: 2, ram_mb: 2048, gpu_mb: 0, currency: 'USD', hourly: 13.39 / 720, billing_seconds: 1, ...dated },
        { id: 'fly-iad-1core', provider: 'fly', region: 'iad', kind: 'cpu', cpu: null, cores: 1, ram_mb: 2048, gpu_mb: 0, currency: 'USD', hourly: .01, billing_seconds: 1, ...dated }];
    const sent = [];
    const fetchImpl = async (url, opts) => { sent.push({ url, ...opts }); return { ok: true, status: 200, json: async () => ({ id: 'remote' }) }; };
    const config = { providers: { daytona: {}, fly: {} } };
    const ps = createSandboxProviders({ config, now, prices: async () => book, fetchImpl });

    // Before a price is chosen, the core rows answer the public offers, quote-only, for what they are.
    const open = await ps.daytona.quote();
    assert.deepEqual(open.map(q => q.id), ['daytona-us-1core-2gb', 'daytona-eu-1core-2gb']);
    assert.ok(open.every(q => q.provisionable === false && /choose its price/.test(q.reason)));

    // Pinned, the core row quotes at its own price, 1 core and 2 GB, and says what Run asks the API for.
    config.providers.daytona = { key: 'fake-key', price_id: 'daytona-eu-1core-2gb', region: 'eu' };
    const [q, ...more] = await ps.daytona.quote();
    assert.equal(more.length, 0);
    assert.equal(q.id, 'daytona-eu-1core-2gb');
    assert.equal(q.provisionable, true);
    assert.equal(q.cores, 1);
    assert.equal(q.ram_mb, 2048);
    assert.equal(q.hourly, .1332, 'the price is the row\'s, never raised or lowered');
    assert.equal(q.cpu, 1, 'the vCPUs one core always holds');
    assert.match(q.size_note, /priced by the core: 1 core and 2 GB/);
    assert.match(q.size_note, /a core is 1 or 2 vCPUs, the provider does not say which, so Run asks for 1 vCPU/i);
    assert.equal(q.checked_at, '2026-12-29T00:00:00Z');
    assert.equal(q.quoted_at, new Date(now()).toISOString());

    // The size sent is in Daytona's own units: 1 vCPU and 2 GiB, never more than the quoted core and memory. A quote
    // whose cpu was raised on its way still asks for the cores' vCPUs only.
    assert.deepEqual(await ps.daytona.provision(q, { label: 'ov-test', image: 'snap', runtime_ms: 120000 }), { id: 'remote' });
    let body = JSON.parse(sent.at(-1).body);
    assert.equal(body.cpu, 1);
    assert.equal(body.memory, 2);
    assert.equal(body.target, 'eu');
    await ps.daytona.provision({ ...q, cpu: 2 }, { label: 'ov-test', image: 'snap', runtime_ms: 120000 });
    assert.equal(JSON.parse(sent.at(-1).body).cpu, 1);

    // A host still pinning a retired id hears the new id for its region, quote-only: nothing is rented at a price
    // the owner did not choose, and nothing goes quiet.
    config.providers.daytona = { key: 'fake-key', price_id: 'daytona-us-2x4', region: 'us' };
    const retired = await ps.daytona.quote();
    assert.equal(retired.length, 1);
    assert.equal(retired[0].id, 'daytona-us-1core-2gb');
    assert.equal(retired[0].provisionable, false);
    assert.match(retired[0].reason, /daytona-us-2x4 is no longer in Exchange's price list; choose daytona-us-1core-2gb in Run's settings/);
    // A region the book no longer names lists every current row, each with its own id.
    config.providers.daytona = { key: 'fake-key', price_id: 'daytona-us-2x4', region: 'us-east-1' };
    assert.deepEqual((await ps.daytona.quote()).map(r => [r.id, r.provisionable]), [['daytona-us-1core-2gb', false], ['daytona-eu-1core-2gb', false]]);
    // An unreadable book still answers none, as before.
    const offline = createSandboxProviders({ config, now, prices: async () => [], fetchImpl });
    assert.deepEqual(await offline.daytona.quote(), []);

    // A vCPU row is unchanged: no size note, its own cpu sent. An adapter that sizes by the vCPU only skips a core row.
    config.providers.fly = { key: 'fake-key', price_id: 'fly-iad-2x2', region: 'iad', project: 'app' };
    const [fq, ...fmore] = await ps.fly.quote();
    assert.equal(fmore.length, 0);
    assert.deepEqual([fq.id, fq.cpu, fq.ram_mb, fq.hourly, fq.provisionable, 'size_note' in fq, 'cores' in fq], ['fly-iad-2x2', 2, 2048, 13.39 / 720, true, false, false]);
    await ps.fly.provision(fq, { label: 'ov-test', image: 'img', runtime_ms: 120000 });
    body = JSON.parse(sent.at(-1).body);
    assert.equal(body.config.guest.cpus, 2);
    config.providers.fly = { key: 'fake-key', price_id: 'fly-iad-1core', region: 'iad', project: 'app' };
    assert.deepEqual(await ps.fly.quote(), [], 'fly sizes by the vCPU: a core row is not guessed');
    config.providers.fly = {};
    assert.deepEqual((await ps.fly.quote()).map(r => r.id), ['fly-iad-2x2']);

    assert.ok(sent.every(c => c.method === 'POST' && !String(c.body).includes('fake-key')), 'only the recorded fake purchases, no key in a body');
    console.log('daytona by the core: core quote and size, retired pin names the new id, vCPU rows unchanged: passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
