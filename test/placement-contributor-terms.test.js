'use strict';
// Contributor terms decide which community machines take a job (plan new 339, RUN_CONTRIBUTOR_TERMS=on): a community
// machine is someone else's computer, so a job goes there only while its contributor's terms in force
// (contributors.inForce(), the machines they own now) offer it for this kind, at this hour, to everyone, for free. The
// terms are read again right before the send; a read that fails keeps the job queued, never sent on a guess; off,
// nothing changes. Real placement, choices, poller and store on a migrated database; Network's lists and Bot are stubs.
//   node test/placement-contributor-terms.test.js
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { testDb } = require('./helpers/db');
const { check, done } = require('./helpers/app');
const store = require('../server/jobs/store');
const { createPoller } = require('../server/jobs/poller');
const { createJobStream } = require('../server/jobs/stream');
const { createPlacement } = require('../server/dispatch/placement');
const { createPlacementChoices } = require('../server/placement-choices');

const NODE = `dev_${ids.ulid()}`;
const ADA = ids.newId('user');    // lends NODE
const BEA = ids.newId('user');    // the person whose job it is, who chose community machines
const CY = ids.newId('user');     // owns NODE after it changes hands

(async () => {
    const t = await testDb();
    let at = Date.parse('2026-12-31T10:30:00Z');
    const clock = () => at;
    const config = (contributorTerms) => ({
        network: { url: 'http://network.invalid', internalUrl: 'http://network.invalid' }, compute: {},
        dispatch: { maxPerTick: 200, pollMs: 1000, unknownPolls: 2, offersTtlMs: 60_000, timeoutMs: 1000, contributorTerms },
        stream: { ringBytes: 1024 * 1024, maxPerJob: 4 },
    });
    // The public list: one community machine. Network's internal list says whose it is (ownedMachines, read afresh).
    const community = () => ({
        offer_id: `off_${NODE}`, kind: 'node', node_id: NODE, region: 'eu', trust: 'community', provider: 'self', capabilities: ['worker:function'],
        health: { status: 'up', checked_at: new Date(at).toISOString() }, pricing: { model: 'prepaid' }, updated_at: new Date(at - 60_000).toISOString(),
    });
    const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ offers: [community()] }) });
    let owner = ADA;
    let networkDown = false;
    let ownedReads = 0;
    const ownedMachines = async () => {
        ownedReads++;
        if (networkDown) throw new Error('Network did not answer');
        return [{ ...community(), offer_id: `own_${NODE}`, trust: 'user-owned', owner, provider: undefined }];
    };
    const choices = createPlacementChoices({ db: t.db, now: clock, ownedMachines });
    await choices.set(BEA, true);
    const terms = (over = {}) => ({
        enabled: true, machines: [NODE], kinds: ['function'], models: [], hours: [{ start: 0, end: 24 }], concurrency: 1,
        price: { per: 'hour', credits: 0 }, audience: 'everyone', group: null, verification: { canaries: false, spot_reruns: false }, ...over,
    });
    const sent = [];
    // afterChoose: runs once the job is chosen, before the send's own checks (what changes while a job waits).
    function poller({ on = true, afterChoose = null } = {}) {
        const stream = createJobStream({ config: config(on) });
        const placement = createPlacement({ config: config(on), db: t.db, fetchImpl, now: clock, log: { warn() {}, debug() {} }, choices });
        const watched = afterChoose ? { ...placement, choose: async (...a) => { const c = await placement.choose(...a); if (c) await afterChoose(); return c; } } : placement;
        const bot = {
            enabled: true,
            send: async ({ nodeId, job }) => { sent.push({ to: nodeId, id: job.id }); return { sent: true, job: { state: 'queued' } }; },
            state: async (id) => ({ job: { id, state: 'queued' }, stdout: { text: '', first_seq: null, last_seq: null } }),
            cancel: async () => ({ sent: true }),
        };
        const p = createPoller({ config: config(on), db: t.db, store, stream, bot, provider: { enabled: false }, placement: watched, now: clock,
            events: { started: async () => {}, ofState: async () => {} }, log: { warn() {}, error() {} } });
        return { p, stream };
    }
    async function queue(extra = {}) {
        await t.db.query('DELETE FROM run_jobs');
        sent.length = 0;
        await store.mint(t.db, {
            ...extra, class: 'function', args: {}, artifact: { name: 'test', version: '1.0.0' },
            limits: { wall_ms: 30_000, cpu_ms: 30_000, mem_bytes: 268_435_456 },
        }, { projectId: ids.newId('project'), requester: `user:${BEA}`, idempotencyKey: `terms:${ids.ulid()}`, now: at - 1000 });
    }
    const stateOfJob = () => t.db.value('SELECT state FROM run_jobs');
    async function tickOnce(opts) {
        const { p, stream } = poller(opts);
        await p.tick();
        stream.close();
        return p.status();
    }
    const offer = (body) => choices.contributors.set(ADA, body);

    try {
        await check('off (the default): a community machine takes the job as before, with no terms saved', async () => {
            await queue();
            await tickOnce({ on: false });
            assert.deepEqual(sent.map((s) => s.to), [NODE]);
        });

        await check('on: no terms saved is no, and the job waits queued', async () => {
            await queue();
            await tickOnce();
            assert.deepEqual(sent, []);
            assert.equal(await stateOfJob(), 'queued');
        });

        await check('on: terms that offer the machine for this kind, now, to everyone, for free place the job there', async () => {
            await offer(terms());
            await queue();
            await tickOnce();
            assert.deepEqual(sent.map((s) => s.to), [NODE]);
            assert.equal(await stateOfJob(), 'placed');
        });

        await check('on: terms that do not cover this job keep the machine out', async () => {
            for (const [why, body] of [
                ['another kind', terms({ kinds: ['browser'] })],
                ['outside the hours (UTC)', terms({ hours: [{ start: 12, end: 18 }] })],
                ['followers only (not read yet)', terms({ audience: 'followers' })],
                ['a price (nothing pays the contributor yet)', terms({ price: { per: 'hour', credits: 5 } })],
                ['turned off', terms({ enabled: false })],
            ]) {
                await offer(body);
                await queue();
                await tickOnce();
                assert.deepEqual(sent, [], `sent with terms of ${why}`);
                assert.equal(await stateOfJob(), 'queued', why);
            }
            // The clock moved on into the window: the same terms place it.
            await offer(terms({ hours: [{ start: 12, end: 18 }] }));
            at += 2 * 3600_000;
            await queue();
            await tickOnce();
            assert.deepEqual(sent.map((s) => s.to), [NODE], 'inside the window the job goes');
            at -= 2 * 3600_000;
        });

        await check('on: a machine that changed hands is not offered by its old owner\'s terms (saved before the ownership check too)', async () => {
            await t.db.query(`INSERT INTO run_contributor_choices (subject, enabled, terms, updated_at) VALUES ($1, true, $2, $3)
                ON CONFLICT (subject) DO UPDATE SET enabled = true, terms = EXCLUDED.terms, updated_at = EXCLUDED.updated_at`,
            [ADA, JSON.stringify((({ enabled, ...rest }) => rest)(terms())), at]);
            owner = CY;
            await queue();
            await tickOnce();
            assert.deepEqual(sent, []);
            owner = ADA;
        });

        await check('on: terms turned off while the job waited are read again right before the send', async () => {
            await offer(terms());
            await queue();
            const status = await tickOnce({ afterChoose: () => offer(terms({ enabled: false })) });
            assert.deepEqual(sent, [], 'sent after the contributor turned the offer off');
            assert.equal(await stateOfJob(), 'queued');
            assert.equal(status.errors || 0, 0);
            // A machine taken back while the job waited: the same.
            await offer(terms());
            await queue();
            await tickOnce({ afterChoose: async () => { owner = CY; } });
            owner = ADA;
            assert.deepEqual(sent, [], 'sent to a machine that changed hands while the job waited');
        });

        await check('on: a job pinned to a community machine waits queued while its terms do not offer it, then goes there', async () => {
            await offer(terms({ enabled: false }));
            await queue({ node: NODE });
            await tickOnce();
            assert.deepEqual(sent, [], 'a pinned job went to a machine its contributor does not offer');
            assert.equal(await stateOfJob(), 'queued', 'and it is not moved or failed');
            await offer(terms());
            await tickOnce();
            assert.deepEqual(sent.map((s) => s.to), [NODE]);
        });

        await check('on: Network that cannot say whose machine it is keeps the job queued, at the choice and right before the send', async () => {
            await offer(terms());
            await queue();
            networkDown = true;
            await tickOnce();
            networkDown = false;
            assert.deepEqual(sent, [], 'a failed read was read as yes');
            assert.equal(await stateOfJob(), 'queued');

            const before = ownedReads;
            const status = await tickOnce({ afterChoose: async () => { networkDown = true; } });
            networkDown = false;
            assert.ok(ownedReads > before + 1, 'the send read the list again, past the choice\'s read');
            assert.deepEqual(sent, [], 'a failed read right before the send was read as yes');
            assert.equal(await stateOfJob(), 'queued', 'and the job is not failed for it');
            assert.match(status.last_error || '', /could not read whose machine/);

            await tickOnce();
            assert.deepEqual(sent.map((s) => s.to), [NODE], 'with Network back the next tick sends it');
        });

        await check('on: a failed read of the terms themselves keeps the job queued', async () => {
            await queue();
            const real = t.db.many.bind(t.db);
            t.db.many = async (sql, params) => { if (/run_contributor_choices/.test(sql)) throw new Error('database unavailable'); return real(sql, params); };
            try { await tickOnce(); } finally { t.db.many = real; }
            assert.deepEqual(sent, []);
            assert.equal(await stateOfJob(), 'queued');
        });
    } finally {
        await t.close();
    }
    done();
})();
