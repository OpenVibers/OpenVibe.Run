'use strict';
/**
 * The owner's own machine that is also a desk host for other people (12-13, ov-node-01): Bot lists it user-owned and not
 * shared, but sandboxed, and its Link runs every desk in the sandbox whose browser needs Network's egress plan. Run
 * prepares that plan for such a host too; a plain own machine gets none.
 */
const assert = require('assert/strict');
const { ids } = require('openvibe-contracts');
const { createDeskClient } = require('../server/sessions/desks');
const { goingOutThrough } = require('../server/sessions/link-egress');
const store = require('../server/sessions/store');

(async () => {
    const owner = `usr_${ids.ulid()}`;
    const sandboxedOwn = `dev_${ids.ulid()}`, plainOwn = `dev_${ids.ulid()}`;
    const calls = [];
    const leases = new Map();
    const now = Date.now();
    let mode = 'wait', failRevoke = false;
    const config = { oauth: { clientId: 'run', clientSecret: 'test-only' }, network: { internalUrl: 'https://network.test' },
        dispatch: { botUrl: 'https://bot.test', botAudience: 'openvibe.bot', timeoutMs: 1000 } };
    const client = createDeskClient({ config, now: () => now, fetchImpl: async (url, options) => {
        const json = (value) => new Response(JSON.stringify(value), { status: 200 });
        if (url.endsWith('/oauth/token')) return json({ access_token: 'test-only', token_type: 'Bearer', expires_in: 3600 });
        const method = options.method;
        const body = options.body && JSON.parse(options.body);
        const authority = new URL(url).hostname;
        calls.push({ url, method, body, authority });
        if (authority === 'network.test') {
            if (method === 'PUT') return json({ mode, device_name: 'Home fixture' });
            return new Response(null, { status: method === 'DELETE' && failRevoke ? 503 : 204 });
        }
        assert.equal(authority, 'bot.test');
        assert.equal(options.headers['X-OV-Subject'], owner, 'Bot always sees the desk owner, never a lender');
        if (url.endsWith('/desk-hosts')) return json({ hosts: [
            { machine_id: sandboxedOwn, trust: 'user-owned', shared: false, sandboxed: true, online: true },
            { machine_id: plainOwn, trust: 'user-owned', shared: false, online: true },
        ] });
        if (method === 'POST') {
            const lease = { ...body, machine_id: url.includes(sandboxedOwn) ? sandboxedOwn : plainOwn, shared: false };
            leases.set(body.desk, lease);
            return json(lease);
        }
        const desk = url.split('/').at(-1);
        if (method === 'GET') return leases.has(desk) ? json(leases.get(desk)) : new Response(null, { status: 404 });
        assert.equal(method, 'DELETE');
        leases.delete(desk);
        return new Response(null, { status: 204 });
    } });
    const request = () => {
        const session = `ses_${ids.ulid()}`;
        return { session, desk: store.deskOf(session), kind: 'browser', width: 1280, height: 800 };
    };
    const receipt = (from) => calls.slice(from).map((c) => [c.authority, c.method]);
    await client.hosts(owner);

    const privateDesk = request();
    let before = calls.length;
    await assert.rejects(client.lease(sandboxedOwn, owner, privateDesk), { code: 'run.egress.waiting' });
    assert.deepEqual(receipt(before), [['network.test', 'PUT']], 'wait is not permission to start Bot directly');

    mode = 'link';
    for (const desk of [privateDesk, request()]) {
        before = calls.length;
        await client.lease(sandboxedOwn, owner, desk);
        assert.deepEqual(receipt(before), [['network.test', 'PUT'], ['bot.test', 'POST']]);
        const { credential, ...plan } = calls[before].body;
        assert.match(credential, /^[A-Za-z0-9_-]{43}$/);
        assert.deepEqual(plan, { owner, machine: sandboxedOwn, desk: desk.desk, expires_at: now + 120_000 },
            'the private browsing lease is short-lived, owner-bound, and has no lending setting');
        assert.deepEqual(calls[before + 1].body, desk, 'Bot never sees the egress credential');
        assert.equal(goingOutThrough(desk.session), 'Going out through: Home fixture', 'the placement receipt is only a display label');
        before = calls.length;
        await client.get(sandboxedOwn, desk.desk, owner);
        assert.deepEqual(receipt(before), [['bot.test', 'GET'], ['network.test', 'POST']]);
        assert.ok(calls.at(-1).url.endsWith(`/sessions/${desk.session}/renew`));
        before = calls.length;
        await client.end(sandboxedOwn, desk.desk, owner, { expectedSession: desk.session });
        assert.deepEqual(receipt(before), [['bot.test', 'GET'], ['network.test', 'DELETE'], ['bot.test', 'DELETE']],
            'attempt exact egress revocation before stopping Bot, even when Network refuses the revoke');
        assert.ok(calls[before + 1].url.endsWith(`/sessions/${desk.session}`));
        assert.equal(goingOutThrough(desk.session), null);
        before = calls.length;
        assert.equal(await client.get(sandboxedOwn, desk.desk, owner), null);
        assert.deepEqual(receipt(before), [['bot.test', 'GET']], 'a stopped desk does not renew its egress');
        failRevoke = true; // the second Stop proves the same ordering when Network is unavailable
    }

    const directDesk = request();
    before = calls.length;
    await client.lease(plainOwn, owner, directDesk);
    await client.get(plainOwn, directDesk.desk, owner);
    await client.end(plainOwn, directDesk.desk, owner, { expectedSession: directDesk.session });
    assert.deepEqual(receipt(before), [['bot.test', 'POST'], ['bot.test', 'GET'], ['bot.test', 'GET'], ['bot.test', 'DELETE']],
        'an unsandboxed own desk never needs a Network egress record');
    console.log('own sandboxed Link egress: Network decision, owner-only credential and Stop/renew boundary passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
