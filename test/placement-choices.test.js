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
    const t = await boot();
    const ada = ids.newId('user');
    const as = { token: t.network.signUser({ subject: ada }) };
    const realMaybe = t.db.maybe.bind(t.db);
    let down = false;
    let failNextRead = false;
    t.db.maybe = async (sql, params) => {
        if (/run_placement_choices/.test(sql) && (down || failNextRead)) { failNextRead = false; throw new Error('database unavailable'); }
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
            await assert.rejects(() => choices.get(ada), /database unavailable/);
            down = false;
            assert.strictEqual(await choices.allowsCommunity(ada), true, 'the failure was not cached');
        });
    } finally {
        t.db.maybe = realMaybe;
        await t.close?.();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
