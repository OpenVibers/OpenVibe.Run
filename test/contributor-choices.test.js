'use strict';
/**
 * Contributor terms (plan new 339): a person explicitly chooses host scope, kinds, models, UTC hours,
 * concurrency, price, audience and opt-in verification for lending their machines. Nothing is enabled
 * by default, only the person themselves can change their terms, invalid documents change nothing,
 * and two people's terms stay separate.
 *
 *   node test/contributor-choices.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { createContributorChoices, normalize } = require('../server/contributor-choices');

(function main() {
    (async () => {
        // Run's registry secret, so the internal list of people's own machines is read (an enabled offer needs it).
        const t = await boot({ env: { OV_OAUTH_CLIENT_SECRET: 'run-test-secret' } });
        const ada = ids.newId('user');
        const bea = ids.newId('user');
        const carol = ids.newId('user');
        const first = ids.newId('device');
        const second = ids.newId('device');
        const third = ids.newId('device');
        const fourth = ids.newId('device');
        const own = (owner, node) => ({ offer_id: `node:${node}`, node_id: node, kind: 'node', region: 'eu', trust: 'user-owned', owner,
            capabilities: ['worker:browser'], health: { status: 'up', checked_at: new Date().toISOString() }, pricing: { model: 'prepaid' }, updated_at: new Date().toISOString() });
        t.network.setOffers([own(ada, first), own(ada, second), own(bea, third), own(carol, fourth)]);
        const as = (subject) => ({ token: t.network.signUser({ subject }) });
        const base = {
            enabled: true,
            machines: [second, first],
            kinds: ['browser', 'ai'],
            models: ['llama3.1:8b', 'qwen2.5:7b'],
            hours: [{ start: 20, end: 22 }, { start: 9, end: 17 }],
            concurrency: 2,
            price: { per: 'hour', credits: 0 },
            audience: 'everyone',
            group: null,
            verification: { canaries: true, spot_reruns: false },
        };
        const noExplain = ({ explain, ...rest }) => { assert.match(explain, /off by default/); return rest; };

        try {
            await check('terms start closed and are only for the signed-in person', async () => {
                const r = await t.call('GET', '/api/v1/me/contributor', as(ada));
                assert.strictEqual(r.status, 200, r.text);
                assert.deepStrictEqual(noExplain(r.json), {
                    enabled: false, machines: [], kinds: [], models: [], hours: [], concurrency: 1,
                    price: { per: 'hour', credits: 0 }, audience: 'group', group: null,
                    verification: { canaries: false, spot_reruns: false }, updated_at: null,
                });
                assert.match(r.json.explain, /does not publish an offer/);
                const anon = await t.call('GET', '/api/v1/me/contributor', { token: null });
                assert.strictEqual(anon.status, 401, anon.text);
                assert.strictEqual(anon.json.code, 'run.contributor.person_only');
                const service = await t.call('GET', '/api/v1/me/contributor', { token: t.network.signService({ sub: 'svc:live', cap: ['run.job.read'] }) });
                assert.strictEqual(service.status, 403, service.text);
                assert.strictEqual(service.json.code, 'run.contributor.person_only');
                const putAnon = await t.call('PUT', '/api/v1/me/contributor', { token: null, body: base });
                assert.strictEqual(putAnon.status, 401, putAnon.text);
            });

            await check('a person saves explicit complete terms and reads the normalized document back', async () => {
                const r = await t.call('PUT', '/api/v1/me/contributor', { ...as(ada), body: base });
                assert.strictEqual(r.status, 200, r.text);
                const saved = noExplain(r.json);
                assert.deepStrictEqual(saved, {
                    ...base,
                    machines: [first, second].sort(),
                    kinds: ['ai', 'browser'],
                    models: ['llama3.1:8b', 'qwen2.5:7b'],
                    hours: [{ start: 9, end: 17 }, { start: 20, end: 22 }],
                    updated_at: saved.updated_at,
                });
                assert.ok(Number.isFinite(saved.updated_at) && saved.updated_at > 0);
                const got = await t.call('GET', '/api/v1/me/contributor', as(ada));
                assert.deepStrictEqual(noExplain(got.json), saved);

                // Another person's defaults are unaffected; their own terms do not leak.
                assert.strictEqual((await t.call('GET', '/api/v1/me/contributor', as(bea))).json.enabled, false);
                const beaGroup = await t.call('PUT', '/api/v1/me/contributor', {
                    ...as(bea),
                    body: { ...base, machines: [third], kinds: ['desktop'], models: [], audience: 'group', group: 'family', price: { per: 'million_tokens', credits: 250 }, verification: { canaries: false, spot_reruns: true } },
                });
                assert.strictEqual(beaGroup.status, 200, beaGroup.text);
                assert.deepStrictEqual([beaGroup.json.audience, beaGroup.json.group, beaGroup.json.price.credits], ['group', 'family', 250]);
                assert.strictEqual((await t.call('GET', '/api/v1/me/contributor', as(ada))).json.audience, 'everyone');

                // Turning it off keeps the recorded preferences but closes the offer.
                const off = await t.call('PUT', '/api/v1/me/contributor', { ...as(ada), body: { ...base, enabled: false } });
                assert.strictEqual(off.status, 200, off.text);
                assert.deepStrictEqual([off.json.enabled, off.json.machines.length], [false, 2]);
                assert.strictEqual((await t.call('GET', '/api/v1/me/contributor', as(ada))).json.enabled, false);
            });

            await check('invalid terms are refused 422 and leave the saved document untouched', async () => {
                const before = (await t.call('GET', '/api/v1/me/contributor', as(ada))).json;
                const cases = [
                    ['not an object', []],
                    ['enabled not boolean', { ...base, enabled: 'yes' }],
                    ['missing field', (() => { const b = { ...base }; delete b.price; return b; })()],
                    ['unknown field', { ...base, payout: true }],
                    ['enabled without machines', { ...base, machines: [] }],
                    ['bad machine id', { ...base, machines: ['my-laptop'] }],
                    ['repeated machine', { ...base, machines: [first, first] }],
                    ['enabled without kinds', { ...base, kinds: [] }],
                    ['unknown kind', { ...base, kinds: ['gpu'] }],
                    ['ai without models', { ...base, models: [] }],
                    ['bad model', { ...base, models: ['bad model!'] }],
                    ['bad hour', { ...base, hours: [{ start: 23, end: 2 }] }],
                    ['overlapping hours', { ...base, hours: [{ start: 9, end: 17 }, { start: 16, end: 20 }] }],
                    ['enabled without hours', { ...base, hours: [] }],
                    ['concurrency zero', { ...base, concurrency: 0 }],
                    ['concurrency too high', { ...base, concurrency: 65 }],
                    ['fractional concurrency', { ...base, concurrency: 1.5 }],
                    ['bad price unit', { ...base, price: { per: 'token', credits: 1 } }],
                    ['negative credits', { ...base, price: { per: 'hour', credits: -1 } }],
                    ['unknown audience', { ...base, audience: 'public' }],
                    ['group without name', { ...base, audience: 'group', group: null }],
                    ['group on everyone', { ...base, audience: 'everyone', group: 'friends' }],
                    ['verification missing flag', { ...base, verification: { canaries: true } }],
                ];
                for (const [name, body] of cases) {
                    const r = await t.call('PUT', '/api/v1/me/contributor', { ...as(ada), body });
                    assert.strictEqual(r.status, 422, `${name}: ${r.text}`);
                    assert.strictEqual(r.json.code, 'run.contributor.invalid', name);
                }
                const after = (await t.call('GET', '/api/v1/me/contributor', as(ada))).json;
                assert.deepStrictEqual(after, before, 'a refused document writes nothing');
            });

            await check('returned envelopes round-trip; closed defaults reset and a disabled group may be unnamed', async () => {
                const closed = (await t.call('GET', '/api/v1/me/contributor', as(carol))).json;
                assert.deepStrictEqual([closed.enabled, closed.audience, closed.group], [false, 'group', null]);
                // Sending the GET envelope back unchanged ignores its read-only fields and resets to closed defaults.
                const reset = await t.call('PUT', '/api/v1/me/contributor', { ...as(carol), body: closed });
                assert.strictEqual(reset.status, 200, reset.text);
                const resetBody = noExplain(reset.json);
                assert.deepStrictEqual(resetBody, { ...noExplain(closed), updated_at: resetBody.updated_at });
                assert.ok(Number.isFinite(resetBody.updated_at) && resetBody.updated_at > 0);

                // A named group is required while enabled, but disabling may leave the group unnamed and keep choices.
                const grouped = await t.call('PUT', '/api/v1/me/contributor', { ...as(carol), body: { ...base, machines: [fourth], audience: 'group', group: 'family' } });
                assert.strictEqual(grouped.status, 200, grouped.text);
                const unnamed = { ...base, enabled: false, audience: 'group', group: null };
                const disabled = await t.call('PUT', '/api/v1/me/contributor', { ...as(carol), body: unnamed });
                assert.strictEqual(disabled.status, 200, disabled.text);
                assert.deepStrictEqual([disabled.json.enabled, disabled.json.audience, disabled.json.group, disabled.json.machines.length],
                    [false, 'group', null, 2]);
                // Putting the returned saved envelope back keeps the same terms (updated_at and explain are read-only).
                const again = await t.call('PUT', '/api/v1/me/contributor', { ...as(carol), body: disabled.json });
                assert.strictEqual(again.status, 200, again.text);
                assert.deepStrictEqual([again.json.enabled, again.json.machines, again.json.audience, again.json.group], [false, disabled.json.machines, 'group', null]);
                // And the closed GET envelope resets saved terms completely.
                const closedAgain = await t.call('PUT', '/api/v1/me/contributor', { ...as(carol), body: closed });
                assert.strictEqual(closedAgain.status, 200, closedAgain.text);
                assert.deepStrictEqual([closedAgain.json.enabled, closedAgain.json.machines, closedAgain.json.audience, closedAgain.json.group],
                    [false, [], 'group', null]);
                const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'contributor-terms.md'), 'utf8');
                assert.match(doc, /read-only response fields/);
                assert.match(doc, /`updated_at`/);
                assert.match(doc, /`explain`/);
                assert.match(doc, /enabled.*true.*group|group.*required.*enabled/i);
            });

            await check('a fresh instance reads the same stored terms and invalid subjects stay closed', async () => {
                const fresh = createContributorChoices({ db: t.db, now: () => 1_777_000_000_000 });
                const stored = await fresh.get(ada);
                assert.deepStrictEqual([stored.enabled, stored.machines.length, stored.concurrency, stored.audience], [false, 2, 2, 'everyone']);
                assert.deepStrictEqual((await fresh.get('not-a-subject')).machines, []);
                await assert.rejects(() => fresh.set('bad', base), (e) => e.status === 403 && e.code === 'run.contributor.person_only');
                assert.throws(() => normalize({ ...base, concurrency: 999 }), (e) => e.status === 422 && e.code === 'run.contributor.invalid');
            });
        } finally {
            await t.close();
        }
        await done();
    })().catch((e) => { console.error(e); process.exit(1); });
})();
