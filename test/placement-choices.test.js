'use strict';
/**
 * Whose machines run your work (server/placement-choices.js): a failed database read is never shown as the
 * person's choice. GET /api/v1/me/placement answers an error instead of "official only, never chosen", the failure
 * is not cached (their real choice is back on the next read), a PUT answers what it wrote, and placement still
 * fails closed to official machines while the read fails.
 *
 *   node test/placement-choices.test.js
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    // Run's client secret: the delegated (X-OV-Subject) submit asks Network about the project membership.
    const t = await boot({ env: { OV_OAUTH_CLIENT_SECRET: require('crypto').randomBytes(12).toString('hex') } });
    const ada = ids.newId('user');
    const as = { token: t.network.signUser({ subject: ada }) };
    const realMaybe = t.db.maybe.bind(t.db);
    let down = false;
    let failNextRead = false;
    // A slow read: `slow` holds the next read's answer (already read from the database) until slow.release().
    let slow = null;
    const slowRead = () => {
        let release; let read;
        const gate = new Promise((r) => { release = r; });
        const hasRead = new Promise((r) => { read = r; });
        slow = { gate, read };
        return { release, hasRead };
    };
    t.db.maybe = async (sql, params) => {
        if (/run_placement_choices/.test(sql) && (down || failNextRead)) { failNextRead = false; throw new Error('database unavailable'); }
        if (/run_placement_choices/.test(sql) && slow) {
            const held = slow; slow = null;
            const row = await realMaybe(sql, params);
            held.read();
            await held.gate;
            return row;
        }
        return realMaybe(sql, params);
    };

    try {
        await check('a failed read is an error, not "official only", and is not remembered', async () => {
            const saved = await t.call('PUT', '/api/v1/me/placement', { ...as, body: { community: true } });
            assert.strictEqual(saved.status, 200, saved.text);
            assert.strictEqual(saved.json.community, true);
            t.clock.offset += 60_000;   // past the 30 s cache

            down = true;
            const failed = await t.call('GET', '/api/v1/me/placement', as);
            assert.notStrictEqual(failed.status, 200, `a failed read answered 200: ${failed.text}`);
            assert.strictEqual(failed.json && failed.json.community, undefined, 'no choice is reported while the read fails');

            down = false;
            const back = await t.call('GET', '/api/v1/me/placement', as);
            assert.strictEqual(back.status, 200, back.text);
            assert.strictEqual(back.json.community, true, 'the real choice is back at once, not a cached failure');
        });

        await check('a save answers what it wrote even when the read after it fails', async () => {
            const off = await t.call('PUT', '/api/v1/me/placement', { ...as, body: { community: false } });
            assert.strictEqual(off.status, 200, off.text);
            failNextRead = true;
            const on = await t.call('PUT', '/api/v1/me/placement', { ...as, body: { community: true } });
            assert.strictEqual(on.status, 200, on.text);
            assert.strictEqual(on.json.community, true, 'the saved choice, not the old or a default one');
            assert.strictEqual(on.json.official_only, false);
            failNextRead = false;
            assert.strictEqual((await t.call('GET', '/api/v1/me/placement', as)).json.community, true);
        });

        await check('placement fails closed to official machines while the read fails', async () => {
            const { createPlacementChoices } = require('../server/placement-choices');
            const choices = createPlacementChoices({ db: t.db, now: () => Date.now() + t.clock.offset + 120_000 });
            down = true;
            assert.strictEqual(await choices.allowsCommunity(ada), false);
            assert.deepStrictEqual(await choices.get(ada), { community: false, updated_at: null }, 'a plain read answers official machines only');
            await assert.rejects(() => choices.get(ada, { strict: true }), /database unavailable/);
            down = false;
            assert.strictEqual(await choices.allowsCommunity(ada), true, 'the failure was not cached');
        });

        await check('a read that started before a save never replaces the saved choice (no community machines after turning them off)', async () => {
            const bea = ids.newId('user');
            const asBea = { token: t.network.signUser({ subject: bea }) };
            assert.strictEqual((await t.call('PUT', '/api/v1/me/placement', { ...asBea, body: { community: true } })).json.community, true);
            t.clock.offset += 60_000;   // past the 30 s cache
            const { release, hasRead } = slowRead();
            const early = t.call('GET', '/api/v1/me/placement', asBea);   // reads "community on", answers late
            await hasRead;
            const off = await t.call('PUT', '/api/v1/me/placement', { ...asBea, body: { community: false } });
            assert.strictEqual(off.json.community, false, off.text);
            release();
            await early;
            const after = await t.call('GET', '/api/v1/me/placement', asBea);
            assert.strictEqual(after.json.community, false, 'the late read of the old choice was cached over the saved one');

            // The same through placement's own question, on one instance.
            const { createPlacementChoices } = require('../server/placement-choices');
            const choices = createPlacementChoices({ db: t.db, now: () => Date.now() + t.clock.offset });
            await choices.set(bea, true);
            t.clock.offset += 60_000;
            const held = slowRead();
            const asking = choices.allowsCommunity(bea);
            await held.hasRead;
            await choices.set(bea, false);
            held.release();
            await asking;
            assert.strictEqual(await choices.allowsCommunity(bea), false, 'community machines allowed after the person turned them off');

            // Two saves at once: whichever the database kept is what is read back.
            const both = await Promise.all([choices.set(bea, true), choices.set(bea, false)]);
            assert.strictEqual(both.length, 2);
            const kept = await t.db.maybe('SELECT community FROM run_placement_choices WHERE subject = $1', [bea]);
            assert.strictEqual(await choices.allowsCommunity(bea), kept.community);
        });

        await check('a job pinned to a community machine is not refused "turn on community machines" when the choice cannot be read', async () => {
            const cy = ids.newId('user');
            const P = ids.newId('project');
            const NODE = `dev_${ids.ulid()}`;
            t.network.members.set(`${P} ${cy}`, { role: 'owner' });
            t.setOffers([{
                offer_id: 'off_community_pin', kind: 'node', node_id: NODE, region: 'eu-west', cell: 'wnam-1', trust: 'community', provider: 'self',
                capabilities: ['node:http', 'worker:function'], health: { status: 'up', checked_at: new Date().toISOString() },
                pricing: { model: 'prepaid' }, updated_at: new Date().toISOString(),
            }]);
            assert.strictEqual((await t.call('PUT', '/api/v1/me/placement', { token: t.network.signUser({ subject: cy }), body: { community: true } })).status, 200);
            t.clock.offset += 60_000;
            const submit = () => t.call('POST', '/api/v1/jobs', {
                body: t.request({ node: NODE }),
                token: t.network.signService({ sub: 'svc:codes', cap: ['run.job.submit', 'run.job.read'] }),
                headers: { 'X-OV-Subject': cy, 'X-OV-Project': P },
            });
            down = true;
            const refused = await submit();
            down = false;
            assert.notStrictEqual(refused.json && refused.json.code, 'run.job.community_off', `a failed read was answered as "community off": ${refused.text}`);
            assert.strictEqual(refused.status, 503, refused.text);
            assert.match(refused.json.detail, /run\.placement\.unavailable/, refused.text);
            const ok = await submit();
            assert.strictEqual(ok.status, 201, ok.text);
        });
    } finally {
        t.db.maybe = realMaybe;
        await t.close?.();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
