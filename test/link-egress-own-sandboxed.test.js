'use strict';
/**
 * The owner's own machine that is also a desk host for other people (12-13, ov-node-01): Bot lists it user-owned and not
 * shared, but sandboxed, and its Link runs every desk in the sandbox whose browser needs Network's egress plan. Run
 * prepares that plan for such a host too; a plain own machine gets none.
 */
const assert = require('assert/strict');
const { ids } = require('openvibe-contracts');
const { createDeskClient } = require('../server/sessions/desks');
const store = require('../server/sessions/store');

(async () => {
    const owner = `usr_${ids.ulid()}`;
    const sandboxedOwn = `dev_${ids.ulid()}`, plainOwn = `dev_${ids.ulid()}`;
    const calls = [];
    const config = { oauth: { clientId: 'run', clientSecret: 'test-only' }, network: { internalUrl: 'https://network.test' },
        dispatch: { botUrl: 'https://bot.test', botAudience: 'openvibe.bot', timeoutMs: 1000 } };
    const client = createDeskClient({ config, fetchImpl: async (url, options) => {
        const json = (value) => new Response(JSON.stringify(value), { status: 200 });
        if (url.endsWith('/oauth/token')) return json({ access_token: 'test-only', token_type: 'Bearer', expires_in: 3600 });
        calls.push({ url, method: options.method });
        if (url.endsWith('/desk-hosts')) return json({ hosts: [
            { machine_id: sandboxedOwn, trust: 'user-owned', shared: false, sandboxed: true, online: true },
            { machine_id: plainOwn, trust: 'user-owned', shared: false, online: true },
        ] });
        if (url.includes('/internal/egress/')) return options.method === 'PUT' ? json({ mode: 'direct' }) : new Response(null, { status: 204 });
        return json({ ...JSON.parse(options.body), machine_id: url.includes(sandboxedOwn) ? sandboxedOwn : plainOwn, shared: false });
    } });
    await client.hosts(owner);
    const s1 = `ses_${ids.ulid()}`;
    await client.lease(sandboxedOwn, owner, { session: s1, desk: store.deskOf(s1), kind: 'browser', width: 1280, height: 800 });
    assert.ok(calls.some((c) => c.method === 'PUT' && c.url.includes(`/internal/egress/sessions/${s1}`)), 'the sandboxed own host gets its egress plan');
    const s2 = `ses_${ids.ulid()}`;
    const before = calls.length;
    await client.lease(plainOwn, owner, { session: s2, desk: store.deskOf(s2), kind: 'browser', width: 1280, height: 800 });
    assert.ok(!calls.slice(before).some((c) => c.url.includes('/internal/egress/')), 'a plain own machine needs none');
    console.log('link egress: the owner\'s own sandboxed desk host gets the desk\'s egress plan; a plain own machine does not');
})().catch((e) => { console.error(e); process.exitCode = 1; });
