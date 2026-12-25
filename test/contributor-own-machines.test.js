'use strict';
/**
 * Contributor terms offer only the person's own machines (follow-up of plan new 339): an enabled offer names only
 * machines Network's internal user-owned list gives this person, the list the job placer reads; a list that cannot
 * be read saves nothing; turning the offer off needs no check; a slow "on" never lands over a later "off"; and
 * inForce() keeps only the machines the person owns now, terms saved before this check included.
 *
 *   node test/contributor-own-machines.test.js
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { createContributorChoices } = require('../server/contributor-choices');

(async () => {
    // Network's internal list as Network answers it (OpenVibe.Network server/registry/offers.js list()): without a
    // status filter a machine marked down is left out; status=down lists only those. The stub lists every offer.
    let downListFails = false;
    const asNetwork = async (url, init) => {
        if (downListFails && String(url).includes('status=down')) return new Response('{}', { status: 502, headers: { 'Content-Type': 'application/json' } });
        const res = await fetch(url, init);
        if (!String(url).includes('/internal/resources') || !res.ok) return res;
        const doc = await res.json();
        const status = new URL(String(url)).searchParams.get('status');
        const offers = doc.offers.filter((o) => (status ? o.health.status === status : o.health.status !== 'down'));
        return new Response(JSON.stringify({ ...doc, offers, count: offers.length }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
    const t = await boot({ env: { OV_OAUTH_CLIENT_SECRET: 'run-test-secret' }, appOpts: { fetchImpl: asNetwork } });
    // A Run whose read of the people's own machines fails (Network answers 500 to that list only; sign-in still works).
    const listFails = async (url, init) => (String(url).includes('trust=user-owned')
        ? new Response('{}', { status: 500, headers: { 'Content-Type': 'application/json' } }) : fetch(url, init));
    const down = await boot({ env: { OV_OAUTH_CLIENT_SECRET: 'run-test-secret' }, appOpts: { fetchImpl: listFails } });
    const ada = ids.newId('user');
    const bea = ids.newId('user');
    const adaHome = ids.newId('device');
    const adaLaptop = ids.newId('device');
    const beaTower = ids.newId('device');
    const unknown = ids.newId('device');
    const own = (owner, node, status = 'up') => ({ offer_id: `node:${node}`, node_id: node, kind: 'node', region: 'eu', trust: 'user-owned', owner,
        capabilities: ['worker:browser'], health: { status, checked_at: new Date().toISOString() }, pricing: { model: 'prepaid' }, updated_at: new Date().toISOString() });
    // Ada's laptop is offline: Network keeps it on the list, marked down, and it is still hers.
    t.network.setOffers([own(ada, adaHome), own(ada, adaLaptop, 'down'), own(bea, beaTower)]);
    const as = (subject) => ({ token: t.network.signUser({ subject }) });
    const terms = (machines, over = {}) => ({
        enabled: true, machines, kinds: ['browser'], models: [], hours: [{ start: 9, end: 17 }], concurrency: 1,
        price: { per: 'hour', credits: 0 }, audience: 'everyone', group: null, verification: { canaries: false, spot_reruns: false }, ...over,
    });
    const put = (who, body, app = t) => app.call('PUT', '/api/v1/me/contributor', { token: app.network.signUser({ subject: who }), body });
    const rows = async (db, who) => Number(await db.value('SELECT count(*) FROM run_contributor_choices WHERE subject = $1', [who]));

    try {
        await check('an enabled offer naming a machine that is not yours is refused and saves nothing', async () => {
            for (const machines of [[beaTower], [unknown], [adaHome, beaTower]]) {
                const r = await put(ada, terms(machines));
                assert.strictEqual(r.status, 422, r.text);
                assert.strictEqual(r.json.code, 'run.contributor.not_your_machine');
                assert.ok(!r.json.detail.includes(adaHome), 'only the machines that are not yours are named');
                assert.ok(!r.json.detail.includes(bea), 'whose machine it is is never said');
            }
            assert.strictEqual(await rows(t.db, ada), 0);
            assert.strictEqual((await t.call('GET', '/api/v1/me/contributor', as(ada))).json.enabled, false);
        });

        await check('your own machines are accepted, an offline one too', async () => {
            const r = await put(ada, terms([adaLaptop, adaHome]));
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual([r.json.enabled, r.json.machines], [true, [adaHome, adaLaptop].sort()]);
            // Only her offline laptop, with the list read again: still hers.
            const alone = await put(ada, terms([adaLaptop], { concurrency: 2 }));
            assert.strictEqual(alone.status, 200, alone.text);
            assert.deepStrictEqual(alone.json.machines, [adaLaptop]);
        });

        await check('the check that counts an offline machine leaves placement\'s live list as it was', async () => {
            const all = await t.dispatch.ownedOffers({ maxAgeMs: 0, withDown: true });
            assert.ok(all.some((o) => o.node_id === adaLaptop), 'the offline machine is read for the ownership check');
            const live = await t.dispatch.ownedOffers();
            assert.ok(!live.some((o) => o.node_id === adaLaptop), 'placement never sees a machine that is down');
            assert.ok(live.some((o) => o.node_id === adaHome));
        });

        await check('the offline machines\' list counts only when it is read, and never over the live owner', async () => {
            downListFails = true;
            try {
                const r = await put(ada, terms([adaHome]));
                assert.strictEqual(r.status, 503, r.text);
                assert.strictEqual(r.json.code, 'run.contributor.check_unavailable');
            } finally { downListFails = false; }
            // An old record, marked down, still names Ada for Bea's machine: the live list says whose it is now.
            const offers = [own(ada, adaHome), own(ada, adaLaptop, 'down'), own(bea, beaTower), { ...own(ada, beaTower, 'down'), offer_id: `old:${beaTower}` }];
            t.network.setOffers(offers);
            try {
                const r = await put(ada, terms([beaTower]));
                assert.strictEqual(r.status, 422, r.text);
                // Down on both records, naming two people: it is nobody's.
                t.network.setOffers([own(ada, adaHome), own(ada, adaLaptop, 'down'), own(bea, beaTower, 'down'), offers[3]]);
                for (const who of [ada, bea]) assert.strictEqual((await put(who, terms([beaTower]))).status, 422);
            } finally { t.network.setOffers([own(ada, adaHome), own(ada, adaLaptop, 'down'), own(bea, beaTower)]); }
        });

        await check('a list that cannot be read saves nothing, and turning off still works', async () => {
            const before = (await down.call('GET', '/api/v1/me/contributor', { token: down.network.signUser({ subject: ada }) })).json;
            const r = await put(ada, terms([adaHome]), down);
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(r.json.code, 'run.contributor.check_unavailable');
            assert.strictEqual(await rows(down.db, ada), 0, 'an unread list is never "all of them"');
            assert.deepStrictEqual((await down.call('GET', '/api/v1/me/contributor', { token: down.network.signUser({ subject: ada }) })).json, before);
            const off = await put(ada, terms([adaHome], { enabled: false }), down);
            assert.strictEqual(off.status, 200, off.text);
            assert.strictEqual(off.json.enabled, false);
        });

        await check('without the registry secret no machine is known to be yours', async () => {
            const bare = await boot();
            try {
                const r = await put(ada, terms([adaHome]), bare);
                assert.strictEqual(r.status, 422, r.text);
                assert.strictEqual(r.json.code, 'run.contributor.not_your_machine');
            } finally { await bare.close(); }
        });

        // The same code against the same database, with the list held open so a second save can land meanwhile.
        const gated = () => {
            let release;
            const gate = new Promise((r) => { release = r; });
            const c = createContributorChoices({ db: t.db, ownedMachines: async () => { await gate; return [own(bea, beaTower)]; } });
            return { c, release };
        };

        await check('turning off while an "on" waits on the check: the off stays', async () => {
            const { c, release } = gated();
            const plain = createContributorChoices({ db: t.db, ownedMachines: async () => [own(bea, beaTower)] });
            await plain.set(bea, terms([beaTower], { enabled: false }));
            const on = c.set(bea, terms([beaTower]));
            await new Promise((r) => setTimeout(r, 20));
            const off = await plain.set(bea, terms([beaTower], { enabled: false, concurrency: 2 }));
            assert.strictEqual(off.enabled, false);
            release();
            await assert.rejects(on, (e) => e.status === 409 && e.code === 'run.contributor.changed');
            const now = await plain.get(bea);
            assert.deepStrictEqual([now.enabled, now.concurrency], [false, 2], 'the later "off" is what is saved');

            // A first save, with no row yet, is overtaken the same way.
            const fresh = ids.newId('user');
            const g2 = createContributorChoices({ db: t.db, ownedMachines: async () => { await new Promise((r) => setTimeout(r, 40)); return [own(fresh, beaTower)]; } });
            const first = g2.set(fresh, terms([beaTower]));
            await plain.set(fresh, terms([beaTower], { enabled: false }));
            await assert.rejects(first, (e) => e.status === 409);
            assert.strictEqual((await plain.get(fresh)).enabled, false);
        });

        await check('the same "on" sent twice at once is one save', async () => {
            const [a, b] = await Promise.all([put(ada, terms([adaHome], { concurrency: 3 })), put(ada, terms([adaHome], { concurrency: 3 }))]);
            assert.deepStrictEqual([a.status, b.status], [200, 200], `${a.text} ${b.text}`);
            assert.strictEqual(await rows(t.db, ada), 1);
            assert.strictEqual((await t.call('GET', '/api/v1/me/contributor', as(ada))).json.concurrency, 3);
        });

        await check('inForce keeps only the machines you own now, terms saved before this check included', async () => {
            // Saved by the release before this one, when no machine was checked.
            const old = ids.newId('user');
            const oldTerms = terms([adaHome, unknown]);
            const { enabled, ...rest } = oldTerms;
            await t.db.query('INSERT INTO run_contributor_choices (subject, enabled, terms, updated_at) VALUES ($1, $2, $3, $4)', [old, enabled, JSON.stringify(rest), 1]);
            let list = [own(old, unknown), own(ada, adaHome)];
            let fail = false;
            let reads = 0;
            const c = createContributorChoices({ db: t.db, ownedMachines: async () => { reads++; if (fail) throw new Error('Network answered HTTP 500'); return list; } });
            const kept = await c.inForce(old);
            assert.deepStrictEqual([kept.enabled, kept.machines, kept.dropped], [true, [unknown], [adaHome]]);
            // The machine changed hands since: nothing of theirs is left, so nothing is offered.
            list = [own(ada, unknown), own(ada, adaHome)];
            const none = await c.inForce(old);
            assert.deepStrictEqual([none.enabled, none.machines], [false, []]);
            // An unread list is neither "none of yours" nor "all of them".
            fail = true;
            await assert.rejects(c.inForce(old), (e) => e.status === 503 && e.code === 'run.contributor.check_unavailable');
            // An offer that is off asks Network nothing.
            const n = reads;
            assert.strictEqual((await c.inForce(ids.newId('user'))).enabled, false);
            assert.strictEqual(reads, n);
        });
    } finally {
        await t.close();
        await down.close();
    }
    await done();
})().catch((e) => { console.error(e); process.exit(1); });
