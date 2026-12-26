'use strict';
// The interactive reserve (plan 51, 12-23): a long CI job took one of a machine's two slots and live captions' retries ran
// out while the other went to more background work. With RUN_INTERACTIVE_RESERVE_SLOTS=1 a background or bulk job leaves a
// machine's last free slot to interactive, realtime and critical jobs and waits queued; a one-slot machine still runs
// anyone's job, and with the setting at 0 (the default) nothing changes. Real placement on a migrated database; only
// Network's offer list is a stub.
//   node test/interactive-reserve.test.js
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { testDb } = require('./helpers/db');
const { createPlacement } = require('../server/dispatch/placement');

const NODE = `dev_${ids.ulid()}`;
const SMALL = `dev_${ids.ulid()}`;

(async () => {
    const t = await testDb();
    try {
        const now = Date.now();
        const offer = (node, slots) => ({
            offer_id: `off_${node}`, kind: 'node', node_id: node, region: 'eu', trust: 'first-party', capabilities: ['worker:linux'],
            health: { status: 'up', checked_at: new Date(now).toISOString() }, pricing: { model: 'prepaid' },
            // Reported a minute ago: every job placed below is after the report, so Run subtracts it.
            updated_at: new Date(now - 60_000).toISOString(), capacity: { workers: { linux: slots } },
        });
        let published = [offer(NODE, 2)];
        const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ offers: published }) });
        const placerWith = (reserve) => createPlacement({
            db: t.db, now: () => now, fetchImpl, log: { warn() {}, debug() {} },
            choices: { allowsCommunity: async () => false },
            config: { network: { url: 'http://network.invalid', internalUrl: 'http://network.invalid' }, compute: {},
                dispatch: { offersTtlMs: 0, timeoutMs: 1000, ...(reserve === undefined ? {} : { interactiveReserve: reserve }) } },
        });
        const job = (latency, extra = {}) => ({
            id: ids.newId('job'), class: 'linux', requester: 'svc:checks',
            job: { ...(latency ? { requirements: { kind: 'run.linux', mobility: 'job', latency_class: latency, objective: 'balanced' } } : {}), ...extra },
        });
        const occupy = async (row, node) => t.db.query(
            `INSERT INTO run_jobs (id, project_id, requester, idempotency_key, class, job, ttl_ms, state, node_id, created_at, updated_at)
             VALUES ($1, $2, 'svc:checks', $3, 'linux', $4, 600000, 'running', $5, $6, $6)`,
            [row.id, ids.newId('project'), `k:${row.id}`, JSON.stringify({ ...row.job, placed_at: now }), node, now]);
        const clear = () => t.db.query("UPDATE run_jobs SET state = 'succeeded' WHERE state IN ('placed', 'running')");

        const placer = placerWith(1);
        // An idle two-slot machine: the first CI job runs.
        const ci = job('background');
        assert.equal((await placer.choose(ci))?.node_id, NODE, 'an idle machine runs a background job');
        await occupy(ci, NODE);
        // One slot left: it is kept, so the next background or bulk job waits queued.
        assert.equal(await placer.choose(job('background')), null, 'a background job does not take the last free slot');
        assert.equal(await placer.choose(job('bulk')), null, 'nor does a bulk job');
        assert.equal(await placer.choose(job(null)), null, 'a job born without requirements is background (the contract default)');
        // Live captions get it.
        const captions = job('interactive');
        assert.equal((await placer.choose(captions))?.node_id, NODE, 'an interactive job takes the kept slot');
        await occupy(captions, NODE);
        assert.equal(await placer.choose(job('critical')), null, 'a full machine is full for everyone');

        // A pinned job (Codes C9c) goes through the same rule: it waits for its machine, never moves.
        await clear();
        await occupy(job('background'), NODE);
        assert.equal(await placer.choose(job('background', { node: NODE })), null, 'a pinned background job leaves the kept slot too');
        assert.equal((await placer.choose(job('realtime', { node: NODE })))?.node_id, NODE, 'a pinned realtime job takes it');

        // A machine Run knows only one slot of is never closed to background work.
        await clear();
        published = [offer(SMALL, 1)];
        assert.equal((await placer.choose(job('background')))?.node_id, SMALL, 'a one-slot machine runs a background job');

        // Off by default: the setting at 0, or absent, holds nothing back.
        published = [offer(NODE, 2)];
        await occupy(job('background'), NODE);
        assert.equal((await placerWith(0).choose(job('background')))?.node_id, NODE, 'reserve 0 keeps no slot');
        assert.equal((await placerWith(undefined).choose(job('background')))?.node_id, NODE, 'no setting keeps no slot');
        assert.equal(require('../server/config').loadConfig({}).dispatch.interactiveReserve, 0, 'the default is 0');
        assert.equal(require('../server/config').loadConfig({ RUN_INTERACTIVE_RESERVE_SLOTS: '1' }).dispatch.interactiveReserve, 1);
        console.log('interactive reserve: passed');
    } finally {
        await t.close();
    }
})().catch((e) => { console.error(e); process.exitCode = 1; });
