'use strict';
// A job that may reach the internet goes only to a machine whose owner lends its connection (platform.resource-offer@1
// network_for, Contracts 0.523.0): 'owner' keeps it for the owner's own jobs, 'everyone' lends it, and an offer that
// does not say is 'owner' unless Run rented the machine. A job with no network goes anywhere. choose(), pinStatus() and
// confirm() each apply it; a job that waits only for it says so, in the API and at its end. Real placement, poller and
// store on a migrated database; Network's lists and Bot are stubs.
//   node test/placement-connection-lent.test.js
const assert = require('node:assert/strict');
const contracts = require('openvibe-contracts');
const { ids } = contracts;
const { testDb } = require('./helpers/db');
const { boot, check, done } = require('./helpers/app');
const store = require('../server/jobs/store');
const { createPoller } = require('../server/jobs/poller');
const { createJobStream } = require('../server/jobs/stream');
const { createPlacement } = require('../server/dispatch/placement');
const { agentStepOf } = require('../server/jobs/events');

const WORDS = 'No machine that lends its internet connection is free right now. Without internet access this job could start at once.';
const LENT = 'run.no_connection_lent';
const COMM = `dev_${ids.ulid()}`;   // Ada's machine, lent to the community
const SPARE = `dev_${ids.ulid()}`;  // another community machine, used when two machines are compared
const RENT = `dev_${ids.ulid()}`;   // a machine Run rented
const OWN = `dev_${ids.ulid()}`;    // Bea's own machine
const ADA = ids.newId('user');      // owns COMM
const BEA = ids.newId('user');      // whose job it mostly is

(async () => {
    let at = Date.parse('2026-12-31T10:30:00Z');
    const clock = () => at;
    const config = {
        network: { url: 'http://network.invalid', internalUrl: 'http://network.invalid' }, oauth: { clientId: 'run', clientSecret: 'test-only' },
        compute: { providers: {} },
        dispatch: { maxPerTick: 200, pollMs: 1000, unknownPolls: 2, offersTtlMs: 0, timeoutMs: 1000, contributorTerms: false },
        stream: { ringBytes: 1024 * 1024, maxPerJob: 4 },
    };
    const node = (id, over = {}) => ({
        offer_id: `off_${id}`, kind: 'node', node_id: id, region: 'eu', trust: 'community', provider: 'self', capabilities: ['worker:function'],
        health: { status: 'up', checked_at: new Date(at).toISOString() }, pricing: { model: 'prepaid' }, updated_at: new Date(at - 60_000).toISOString(), ...over,
    });
    // What Network lists: the machines on the node list, and whose machine is whose on the internal user-owned list.
    let listed = [];
    let owned = [];
    const fetchImpl = async (url) => {
        const u = String(url);
        const answer = (doc) => ({ ok: true, status: 200, json: async () => doc });
        if (u.endsWith('/oauth/token')) return answer({ access_token: 'test-only', token_type: 'Bearer', expires_in: 3600 });
        if (u.includes('trust=user-owned')) return answer({ offers: u.includes('status=down') ? [] : owned });
        if (u.includes('kind=node')) return answer({ offers: listed });
        return answer({ offers: [] });
    };
    // COMM with network_for `lent` (undefined: the offer does not say); Network's internal list names Ada its owner.
    const comm = (lent, over = {}) => {
        const offer = node(COMM, { ...(lent ? { network_for: lent } : {}), ...over });
        listed = [offer];
        owned = [{ ...offer, offer_id: `own_${COMM}`, trust: 'user-owned', owner: ADA, provider: undefined }];
        return offer;
    };
    const choices = { allowsCommunity: async () => true, get: async () => ({ community: true }), contributors: null };
    const t = await testDb();
    const placement = createPlacement({ config, db: t.db, fetchImpl, now: clock, log: { warn() {}, debug() {} }, choices });
    const job = (net, who = BEA, extra = {}) => ({
        id: `job_${ids.ulid()}`, class: 'function', requester: who.startsWith('svc:') ? who : `user:${who}`,
        job: { net, requirements: { kind: 'run.function', mobility: 'job', latency_class: 'background', objective: 'balanced' }, ...extra },
    });
    const choose = async (row) => { const why = {}; const chosen = await placement.choose(row, { why }); return { to: chosen && chosen.node_id, why: why.code || null }; };

    try {
        await check('choose(): everyone lends the connection, owner keeps it for the owner\'s own jobs', async () => {
            comm('everyone');
            assert.deepEqual(await choose(job('public')), { to: COMM, why: null }, 'everyone: another person\'s job with the internet goes');
            comm('owner');
            assert.deepEqual(await choose(job('public')), { to: null, why: LENT }, 'owner: another person\'s job with the internet waits, and says why');
            assert.deepEqual(await choose(job('openvibe-only')), { to: null, why: LENT }, 'listed hosts are a network too');
            assert.deepEqual(await choose(job('public', ADA)), { to: COMM, why: null }, 'the owner\'s own job goes');
            assert.deepEqual(await choose(job('none')), { to: COMM, why: null }, 'a job with no network goes anywhere');
            assert.deepEqual(await choose(job('deny')), { to: COMM, why: null }, 'deny is no network too');
            // OpenVibe's own machine is what its offer says too; a service's own job is nobody's own.
            listed = [node(SPARE, { trust: 'first-party', network_for: 'owner' })];
            assert.deepEqual(await choose(job('public', 'svc:codes')), { to: null, why: LENT });
            assert.deepEqual(await choose(job('none', 'svc:codes')), { to: SPARE, why: null });
            listed = [node(SPARE, { trust: 'first-party', network_for: 'everyone' })];
            assert.deepEqual(await choose(job('public', 'svc:codes')), { to: SPARE, why: null });
            // Another machine that lends it: the job goes there instead of waiting.
            listed = [node(COMM, { network_for: 'owner' }), node(SPARE, { network_for: 'everyone' })];
            assert.deepEqual(await choose(job('public')), { to: SPARE, why: null });
        });

        await check('choose(): an offer that does not say is owner, unless Run rented the machine; a rented one is what its offer says', async () => {
            comm(undefined);
            assert.deepEqual(await choose(job('public')), { to: null, why: LENT }, 'missing: another person\'s job waits');
            assert.deepEqual(await choose(job('public', ADA)), { to: COMM, why: null }, 'missing: the owner\'s own job goes');
            assert.deepEqual(await choose(job('none')), { to: COMM, why: null });
            await t.db.query(`INSERT INTO run_compute_rentals (id,pool,provider,remote_id,machine,state,month,currency,hourly_micros,reserved_micros,spent_micros,quote,created_at,deadline)
                VALUES ('rent_lent','jobs','e2b','rem',$1,'running','2026-12','USD',1000000,0,0,'{}',$2,$3)`, [RENT, at - 60_000, at + 3600_000]);
            listed = [node(RENT, { trust: 'partner' })];
            assert.deepEqual(await choose(job('public')), { to: RENT, why: null }, 'rented, missing: the connection is there for the job');
            listed = [node(RENT, { trust: 'partner', network_for: 'owner' })];
            assert.deepEqual(await choose(job('public')), { to: null, why: LENT }, 'rented, owner: what the offer says');
        });

        await check('choose(): a machine that could not take the job anyway does not make the connection the reason', async () => {
            comm('owner', { health: { status: 'down', checked_at: new Date(at).toISOString() } });
            assert.deepEqual(await choose(job('public')), { to: null, why: null }, 'a machine that is down is not lent-only');
            comm('owner', { capabilities: ['worker:code'] });
            assert.deepEqual(await choose(job('public')), { to: null, why: null }, 'a machine that does not run the class is not either');
        });

        await check('pinStatus(): a pinned job that may reach the internet is refused on a machine that keeps its connection', async () => {
            const pin = (net, who = BEA, nodeId = COMM) => placement.pinStatus(nodeId, 'function', `user:${who}`, { fresh: true, net });
            comm('owner');
            assert.deepEqual(await pin('public'), { ok: false, code: LENT, detail: WORDS });
            assert.equal((await pin('public', ADA)).ok, true, 'the owner\'s own job');
            assert.equal((await pin('none')).ok, true, 'no network');
            assert.equal((await pin(undefined)).ok, true, 'no network named');
            comm('everyone');
            assert.equal((await pin('public')).ok, true, 'everyone');
            comm(undefined);
            assert.equal((await pin('public')).code, LENT, 'missing is owner');
            // Bea's own machine that keeps its connection for her: her own job goes.
            const mine = node(OWN, { trust: 'user-owned', owner: BEA, provider: undefined, network_for: 'owner' });
            listed = [];
            owned = [mine];
            assert.equal((await pin('public', BEA, OWN)).ok, true);
        });

        await check('choose(): a job pinned to a machine that keeps its connection waits there and says why', async () => {
            comm('owner');
            assert.deepEqual(await choose(job('public', BEA, { node: COMM })), { to: null, why: LENT });
            assert.deepEqual(await choose(job('none', BEA, { node: COMM })), { to: COMM, why: null });
            assert.deepEqual(await choose(job('public', ADA, { node: COMM })), { to: COMM, why: null });
        });

        await check('confirm(): the offer is read again before the send; a connection no longer lent keeps the job', async () => {
            const confirm = async (row, chosen) => { const why = {}; return [await placement.confirm(row, chosen, why), why.code || null]; };
            comm('everyone');
            const row = job('public');
            const chosen = await placement.choose(row);
            assert.equal(chosen.node_id, COMM);
            assert.deepEqual(await confirm(row, chosen), [true, null]);
            comm('owner');
            assert.deepEqual(await confirm(row, chosen), [false, LENT], 'owner since the choice');
            comm(undefined);
            assert.deepEqual(await confirm(row, chosen), [false, LENT], 'missing since the choice');
            assert.deepEqual(await confirm(job('public', ADA), chosen), [true, null], 'the owner\'s own job');
            assert.deepEqual(await confirm(job('none'), chosen), [true, null], 'no network');
            listed = [];
            assert.deepEqual(await confirm(row, chosen), [false, null], 'an offer that is gone is no yes either');
        });

        await check('the poller keeps the reason on the job, clears it once the job goes, and its end says so', async () => {
            const sent = [];
            let afterChoose = null;   // what changes between the choice and the send
            const poller = () => {
                const stream = createJobStream({ config });
                const watched = { ...placement, choose: async (...a) => { const c = await placement.choose(...a); if (c && afterChoose) afterChoose(); return c; } };
                const bot = {
                    enabled: true,
                    send: async ({ nodeId, job: frame }) => { sent.push({ to: nodeId, id: frame.id }); return { sent: true, job: { state: 'queued' } }; },
                    state: async (id) => ({ job: { id, state: 'queued' }, stdout: { text: '', first_seq: null, last_seq: null } }),
                    cancel: async () => ({ sent: true }),
                };
                return { stream, p: createPoller({ config, db: t.db, store, stream, bot, provider: { enabled: false }, placement: watched, now: clock,
                    events: { started: async () => {}, ofState: async () => {} }, log: { warn() {}, error() {} } }) };
            };
            // One poller throughout: which jobs found no machine is its own memory, and the sweep reads it.
            const { p, stream } = poller();
            const tick = () => p.tick();
            const queue = async (egress) => {
                await t.db.query('DELETE FROM run_jobs');
                sent.length = 0;
                return (await store.mint(t.db, { class: 'function', args: {}, artifact: { name: 'test', version: '1.0.0' }, egress,
                    limits: { wall_ms: 30_000, cpu_ms: 30_000, mem_bytes: 268_435_456 } },
                { projectId: ids.newId('project'), requester: `user:${BEA}`, idempotencyKey: `lent:${ids.ulid()}`, now: at - 1000 })).row;
            };
            const waiting = async (id) => (await store.get(t.db, id)).job.waiting ?? null;

            comm('owner');
            const one = await queue('public');
            await tick();
            assert.deepEqual(sent, []);
            assert.equal(await waiting(one.id), LENT);
            comm('everyone');
            await tick();
            assert.deepEqual(sent.map((s) => s.to), [COMM], 'lent now: it goes');
            assert.equal(await waiting(one.id), null, 'and the reason is gone');

            // Lent at the choice, kept by the time of the send: the send's own read says why.
            const two = await queue('public');
            afterChoose = () => comm('owner');
            await tick();
            assert.deepEqual(sent, [], 'sent to a machine that stopped lending its connection');
            assert.equal(await waiting(two.id), LENT);

            // placement-connection-lent::repeat-withdrawal — lent again at the next choice and kept again by the send: the
            // reason stays on the job (the send's read compares what is saved, not the row the tick began with).
            comm('everyone');
            await tick();
            afterChoose = null;
            assert.deepEqual(sent, [], 'withdrawn a second time: still not sent');
            assert.equal(await waiting(two.id), LENT, 'withdrawn a second time: the reason is kept');

            // It ran out of time waiting for that alone: its end says so, in the API's answer and in the person's step.
            at += 60 * 60_000;
            await p.sweep();
            at -= 60 * 60_000;
            const ended = store.readResult(await store.get(t.db, two.id));
            assert.equal(ended.state, 'expired');
            assert.deepEqual(ended.error, { code: 'run.job.unplaceable', detail: WORDS });
            assert.equal(agentStepOf(await store.get(t.db, two.id), 'expired').reason, WORDS);

            // placement-connection-lent::repeat-withdrawal — withdrawn twice, then lent through the send: it goes once,
            // and the reason is gone.
            const four = await queue('public');
            afterChoose = () => comm('owner');
            comm('everyone');
            await tick();
            comm('everyone');
            await tick();
            assert.deepEqual(sent, []);
            assert.equal(await waiting(four.id), LENT, 'kept after the second withdrawal');
            afterChoose = null;
            comm('everyone');
            await tick();
            await tick();
            assert.deepEqual(sent.map((s) => s.id), [four.id], 'lent through the send: sent once');
            assert.equal(await waiting(four.id), null, 'and the reason is cleared');

            // A job with no network never waits for this.
            comm('owner');
            const three = await queue('none');
            await tick();
            assert.deepEqual(sent.map((s) => s.to), [COMM]);
            assert.equal(await waiting(three.id), null);
            stream.close();
        });
    } finally {
        await t.close();
    }

    // The API: the submit of a pinned job, and GET /jobs/:id?explain=1 while it waits.
    const app = await boot({ env: { OV_OAUTH_CLIENT_SECRET: require('node:crypto').randomBytes(12).toString('hex') } });
    try {
        const P = ids.newId('project');
        const cy = ids.newId('user');
        app.network.members.set(`${P} ${cy}`, { role: 'owner' });
        const token = app.network.signService({ sub: 'svc:codes', cap: ['run.job.submit', 'run.job.read'] });
        const as = { token, headers: { 'X-OV-Subject': cy, 'X-OV-Project': P } };
        assert.equal((await app.call('PUT', '/api/v1/me/placement', { token: app.network.signUser({ subject: cy }), body: { community: true } })).status, 200);

        await check('POST /jobs pinned to a machine that keeps its connection: 422 in plain words; no network is taken', async () => {
            app.setOffers([node(COMM, { network_for: 'owner', health: { status: 'up', checked_at: new Date().toISOString() } })]);
            const refused = await app.call('POST', '/api/v1/jobs', { ...as, body: app.request({ node: COMM, egress: 'public' }) });
            assert.equal(refused.status, 422, refused.text);
            assert.equal(refused.json.code, LENT);
            assert.equal(refused.json.detail, WORDS);
            const taken = await app.call('POST', '/api/v1/jobs', { ...as, body: app.request({ node: COMM, egress: 'none' }) });
            assert.equal(taken.status, 201, taken.text);
        });

        await check('GET /jobs/:id?explain=1 of a job waiting for a lent connection names the reason and the words', async () => {
            const made = await app.call('POST', '/api/v1/jobs', { ...as, body: app.request({ egress: 'public' }) });
            assert.equal(made.status, 201, made.text);
            const id = made.json.job.id;
            const quiet = await app.call('GET', `/api/v1/jobs/${id}?explain=1`, as);
            assert.equal(quiet.json.waiting, null, 'no reason recorded yet: none said');
            await app.db.query(`UPDATE run_jobs SET job = job || '{"waiting":"${LENT}"}'::jsonb WHERE id = $1`, [id]);
            const read = await app.call('GET', `/api/v1/jobs/${id}?explain=1`, as);
            assert.equal(read.status, 200, read.text);
            assert.deepEqual(read.json.waiting, { code: LENT, detail: WORDS });
            assert.equal(read.json.explain.line, WORDS);
            const plain = await app.call('GET', `/api/v1/jobs/${id}`, as);
            assert.equal(plain.json.waiting, undefined, 'the plain read stays the contract\'s shape');
        });

        await check('dispatch::placed-explain-shape: a placed job read with ?explain=1 has no waiting, and without explain it is the contract', async () => {
            const made = await app.call('POST', '/api/v1/jobs', { ...as, body: app.request({ egress: 'public' }) });
            assert.equal(made.status, 201, made.text);
            const id = made.json.job.id;
            // Placed while the waiting reason is still on the row: the reason is a queued job's only.
            await app.db.query(`UPDATE run_jobs SET state = 'placed', node_id = $2, provider = 'self', region = 'eu',
                job = job || jsonb_build_object('waiting', $3::text, 'placed_at', $4::bigint) WHERE id = $1`, [id, COMM, LENT, Date.now()]);
            const read = await app.call('GET', `/api/v1/jobs/${id}?explain=1`, as);
            assert.equal(read.status, 200, read.text);
            assert.equal(read.json.state, 'placed');
            assert.ok(!Object.hasOwn(read.json, 'waiting'), 'a placed job says no waiting at all');
            const { explain: _explain, ...body } = read.json;
            const valid = contracts.validate('run.job-read-result@1', body);
            assert.ok(valid.valid, JSON.stringify(valid.errors));
        });
    } finally {
        await app.close();
    }
    done();
})();
