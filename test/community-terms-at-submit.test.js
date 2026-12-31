'use strict';
// A closed offer is not free capacity: exercise both broker sources, the cached desk list and a pin.
// Local Network fixture and a stub desk directory only. No dispatcher tick or external providers.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers/app');

(async () => {
    const node = ids.newId('device'), owner = ids.newId('user'), reader = ids.newId('user'), project = ids.newId('project');
    const offer = { offer_id: 'off_community_pin', node_id: node, kind: 'node', region: 'eu', trust: 'community', provider: 'self',
        capabilities: ['worker:browser', 'worker:function'], health: { status: 'up', checked_at: new Date().toISOString() },
        pricing: { model: 'prepaid' }, updated_at: new Date().toISOString() };
    const desks = { enabled: true, hosts: async () => [{ machine_id: node, trust: 'community', shared: true, online: true, free: 1, max_browser_desks: 1 }] };
    const t = await boot({ env: { OV_OAUTH_CLIENT_SECRET: require('crypto').randomBytes(12).toString('hex'),
        RUN_COMPUTE_OWNER: reader, RUN_CONTRIBUTOR_TERMS: 'on',
        RUN_COMPUTE_POOLS: JSON.stringify({ web: { kind: 'browser', providers: [] } }) },
        appOpts: { desks, computeAdapters: {}, nodeOffers: async () => [offer] } });
    try {
        const publish = who => t.setOffers([offer, { ...offer, offer_id: 'own_node', trust: 'user-owned', owner: who }]);
        publish(owner);
        t.network.members.set(project + ' ' + reader, { role: 'owner' });
        const as = subject => ({ token: t.network.signUser({ subject }) });
        const save = async (kinds) => {
            const res = await t.call('PUT', '/api/v1/me/contributor', { ...as(owner), body: {
                enabled: true, machines: [node], kinds, models: [], hours: [{ start: 0, end: 24 }], concurrency: 1,
                price: { per: 'hour', credits: 0 }, audience: 'everyone', group: null, verification: { canaries: false, spot_reruns: false },
            } });
            assert.equal(res.status, 200, res.text);
        };
        const read = async () => {
            const list = await t.call('GET', '/api/v1/me/desk-hosts', as(reader));
            const compute = await t.call('GET', '/api/v1/compute/offers?kind=browser');
            assert.equal(list.status, 200, list.text);
            assert.equal(compute.status, 200, compute.text);
            assert.equal(compute.headers.get('cache-control'), 'no-store', 'terms can change before the next request');
            const groups = compute.json.routes.filter(r => r.tier === 'community');
            return [list.json.hosts.length, ...[false, true].map(fabric => groups.filter(g => (g.source === 'fabric') === fabric)
                .reduce((n, g) => n + g.machines, 0))];
        };
        const pin = () => t.call('POST', '/api/v1/jobs', {
            body: t.request({ node }), token: t.network.signService({ sub: 'svc:codes', cap: ['run.job.submit', 'run.job.read'] }),
            headers: { 'X-OV-Subject': reader, 'X-OV-Project': project },
        });
        assert.equal((await t.call('PUT', '/api/v1/me/placement', { ...as(reader), body: { community: true } })).status, 200);
        assert.deepEqual(await read(), [0, 0, 0], 'no terms: absent on all three surfaces');
        await save(['browser']);
        assert.deepEqual(await read(), [1, 1, 1], 'browser offered');
        const denied = await pin();
        assert.equal(denied.status, 422, denied.text);
        assert.equal(denied.json.code, 'run.job.worker_failed');
        assert.equal((await t.db.many('SELECT id FROM run_jobs')).length, 0);
        await save(['function']);
        assert.deepEqual(await read(), [0, 0, 0], 'same cached desk, new terms');
        const ok = await pin();
        assert.equal(ok.status, 201, ok.text);
        // A waiting person's view labels the operator's own machine community. Count only real
        // capacity: the dry-run adapter is asked for a quote only while no desk is offered.
        const at = Date.now();
        await t.db.query(`INSERT INTO run_sessions (id,owner,kind,state,width,height,ttl_s,idle_s,request_digest,created_at,updated_at,compute_pool)
            VALUES ('ses_wait',$1,'browser','placing',1280,720,900,60,'wait',$2,$2,'web')`, ['user:' + reader, at - 60000]);
        let quotes = 0;
        const choices = require('../server/placement-choices').createPlacementChoices({ db: t.db,
            ownedMachines: async () => [{ ...offer, trust: 'user-owned', owner }] });
        const broker = require('../server/compute/broker').createBroker({ db: t.db, choices,
            config: { dispatch: { contributorTerms: true }, compute: { enabled: true, dry_run: true, owner,
                inventory: { [node]: { pool: 'web', ram_mb: 4096, hourly: 0 } }, providers: {},
                pools: { web: { kind: 'browser', strategy: 'cheapest', providers: ['stub'], min_warm: 0, max_machines: 2 } } } },
            desks: { enabled: true, hosts: async who => [{ ...(await desks.hosts())[0], trust: who === owner ? 'user-owned' : 'community' }] },
            adapters: { stub: { quote: async () => { quotes++; return []; } } },
        });
        await broker.tick();
        assert.equal(quotes, 1, 'function-only terms supply no browser slot');
        await save(['browser']);
        await broker.tick();
        assert.equal(quotes, 1, 'a newly offered browser supplies that slot');
        publish(ids.newId('user'));
        assert.deepEqual(await read(), [0, 0, 0], 'a former owner no longer offers this machine');
        console.log('community terms: listing, counts and pinned submission passed');
    } finally { await t.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
