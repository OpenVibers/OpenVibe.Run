'use strict';
// The autoscaler rents only for demand a rental can serve, and counts only the capacity the waiting person may use:
// a session with an origin list runs only on the person's own unshared desk, so it never pays for a rental; a
// community machine serves only a person who chose community machines, so its free slot does not stand in for an
// official rental for a person who did not (sessions/service.js candidates(), server/placement-choices.js).
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { testDb } = require('./helpers/db');
const { createBroker } = require('../server/compute/broker');

(async () => {
    const now = Date.UTC(2026, 11, 22);
    const scenarios = [
        { name: 'an overdue session with an origin list asks for no rental', origins: ['https://example.org'], community: null, rented: false },
        { name: 'the same session without an origin list does ask for one', origins: null, community: null, rented: true },
        { name: 'a free community slot does not stand in for an official rental for an opted-out person', origins: null, community: { optedIn: false }, rented: true },
        { name: 'a free community slot serves a person who chose community machines', origins: null, community: { optedIn: true }, rented: false },
        { name: 'a free community slot does not serve a session whose requirements leave community out', origins: null, community: { optedIn: true, trust: ['first-party', 'partner'] }, rented: true },
    ];
    const wrong = [];
    for (const s of scenarios) {
        const t = await testDb();
        const created = [];
        const COMM = ids.newId('device');
        const person = ids.newId('user');
        const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + ids.newId('user'),
            inventory: s.community ? { [COMM]: { pool: 'p', ram_mb: 4096, region: 'eu', hourly: 0.02, currency: 'USD' } } : {},
            pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 2 } },
            providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
        const adapters = { hetzner: {
            quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: now + 60000 }],
            provision: async () => { created.push('hetzner'); return { id: 'remote-1' }; },
            health: async () => ({ state: 'running' }), release: async () => {},
        } };
        const desks = { enabled: true, hosts: async () => (s.community
            ? [{ machine_id: COMM, trust: 'community', shared: true, online: true, free: 1, max_browser_desks: 2 }] : []) };
        try {
            if (s.community && s.community.optedIn) {
                await t.db.query('INSERT INTO run_placement_choices (subject, community, updated_at) VALUES ($1, true, $2)', [person, now]);
            }
            await t.db.query(`INSERT INTO run_sessions (id, owner, kind, state, width, height, ttl_s, idle_s, request_digest, created_at, updated_at, compute_pool, requirements, task_origins)
                VALUES ('ses_wait', $1, 'browser', 'placing', 1280, 720, 900, 60, 'wait', $2, $2, 'p', $3, $4)`,
            ['user:' + person, now - 60000, s.community && s.community.trust ? JSON.stringify({ trust: s.community.trust }) : null, s.origins ? JSON.stringify(s.origins) : null]);
            await createBroker({ db: t.db, config, adapters, desks, now: () => now }).tick();
            if (created.length !== (s.rented ? 1 : 0)) wrong.push(`${s.name}: rented ${created.length}`);
            else console.log('ok -', s.name);
        } finally { await t.close(); }
    }
    assert.deepEqual(wrong, [], 'every scenario rents exactly when the waiting person could use the rental');
    console.log('autoscaler counts only demand and capacity the waiting person can use: passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
