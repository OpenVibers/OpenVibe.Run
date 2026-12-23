'use strict';
/**
 * What openvibe.run tells crawlers: /llms.txt, /llms-full.txt and IndexNow (the key file and the boot ping,
 * both only with INDEXNOW_KEY).
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { createIndexNow } = require('openvibe-shared/indexnow');
const discovery = require('../server/web/discovery');

const KEY = require('crypto').randomBytes(16).toString('hex');

(async () => {
    const t = await boot();
    try {
        await check('/llms.txt answers 200 text/plain with public references and no private job, admin or stream URL', async () => {
            const r = await t.call('GET', '/llms.txt', { token: null });
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.text, /^# OpenVibe\.Run\n/);
            assert.ok(r.text.includes('http://run.test/index.md'), 'home link points at its Markdown twin');
            assert.ok(r.text.includes('http://run.test/terms'));
            for (const p of ['/', '/updates', '/terms', '/privacy']) {
                const acc = await t.call('GET', p, { token: null, headers: { Accept: 'text/markdown' } });
                assert.match(acc.headers.get('content-type') || '', /^text\/markdown/, `${p} negotiates Markdown`);
                assert.match(acc.headers.get('vary') || '', /Accept/i, `${p} varies on Accept`);
                const html = await t.call('GET', p, { token: null, headers: { Accept: 'text/html' } });
                assert.match(html.headers.get('vary') || '', /Accept/i, `${p} varies on Accept for HTML too`);
            }
            // A shared cache keyed on Vary: Accept serves each negotiated representation after the other was read.
            const negotiatedHtml = await t.call('GET', '/', { token: null, headers: { Accept: 'text/html' } });
            assert.match(negotiatedHtml.headers.get('content-type') || '', /^text\/html/);
            const negotiatedMd = await t.call('GET', '/', { token: null, headers: { Accept: 'text/markdown' } });
            assert.match(negotiatedMd.headers.get('content-type') || '', /^text\/markdown/);
            assert.ok(negotiatedMd.text.startsWith('---\n'), 'negotiated / returns Markdown after the HTML home was read');
            const htmlAgain = await t.call('GET', '/', { token: null, headers: { Accept: 'text/html' } });
            assert.match(htmlAgain.headers.get('content-type') || '', /^text\/html/);
            assert.ok(htmlAgain.text.includes('<main'), 'HTML home stays HTML after the Markdown representation');
            assert.ok(r.text.includes('\n## Optional\n'), 'llms.txt has an Optional section');
            assert.ok(r.text.includes('https://openvibe.services/docs/api/run'));
            assert.ok(r.text.includes('http://run.test/openapi.json'));
            assert.ok(r.text.includes('## Command line'), 'llms.txt has a Command line section');
            assert.ok(r.text.includes(`curl -fsS "http://run.test/openapi.json" | jq '.paths | keys | length'`));
            assert.ok(r.text.includes(`curl -fsS "http://run.test/.well-known/agent.json" | jq '{name, api, openapi}'`));
            assert.ok(r.text.includes(`curl -fsS "http://run.test/index.md" | head -20`));
            assert.ok(r.text.indexOf('## Command line') < r.text.indexOf('## Optional\n'), 'command line comes before Optional');
            // The recipe uses the verified Markdown twin, so a warm cached HTML home cannot be returned for it.
            const warmHtml = await t.call('GET', '/', { token: null, headers: { Accept: 'text/html' } });
            assert.match(warmHtml.headers.get('content-type') || '', /^text\/html/);
            const twin = await t.call('GET', '/index.md', { token: null });
            assert.strictEqual(twin.status, 200);
            assert.match(twin.headers.get('content-type') || '', /^text\/markdown/);
            assert.ok(twin.text.startsWith('---\n'), 'index.md returns Markdown even after the cached HTML home was read');
            assert.ok(!/\/internal\/|\/admin|\/jobs|\/stream/.test(r.text), 'no private or machine route is listed');
            const m = await t.call('GET', '/.well-known/agent.json', { token: null });
            assert.strictEqual(m.status, 200);
            const agent = JSON.parse(m.text);
            assert.strictEqual(agent.docs, 'https://openvibe.services/docs/api/run');
            assert.strictEqual(agent.openapi, 'https://openvibe.run/openapi.json');
            assert.ok(!Object.hasOwn(agent, 'mcp'), 'Run does not own a native MCP endpoint');
        });
        await check('/llms-full.txt answers 200 text/plain within maxBytes and carries the front page text', async () => {
            const r = await t.call('GET', '/llms-full.txt', { token: null });
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.ok(Buffer.byteLength(r.text) <= discovery.MAX_BYTES);
            assert.match(r.text, /^# OpenVibe\.Run\n/);
            assert.match(r.text, /How a job runs/);
            assert.ok(!/<[a-z]+[ >]/.test(r.text), 'plain text, no markup');
            assert.ok(!/\/internal\/|\/admin/.test(r.text));
        });
        await check('without INDEXNOW_KEY the key route is 404 and no notify call is made', async () => {
            assert.strictEqual(t.app.locals.indexnow.enabled, false);
            assert.strictEqual((await t.call('GET', `/${KEY}.txt`, { token: null })).status, 404);
            const sent = [];
            const off = createIndexNow({ host: 'https://run.test', key: '', fetch: async (...a) => { sent.push(a); return { status: 200 }; } });
            assert.strictEqual(discovery.notify(off, { baseUrl: 'https://run.test' }), false);
            await off.flush();
            await off.ping(['https://run.test/']);
            assert.strictEqual(sent.length, 0);
        });
    } finally {
        await t.close();
    }

    const sent = [];
    const indexnow = createIndexNow({ host: 'https://run.test', key: KEY, fetch: async (url, init) => { sent.push(JSON.parse(init.body)); return { status: 200 }; } });
    const k = await boot({ env: { INDEXNOW_KEY: KEY, BASE_URL: 'https://run.test' }, appOpts: { indexnow } });
    try {
        await check('with INDEXNOW_KEY the key route serves the key, and notify sends the public pages in one batch', async () => {
            const r = await k.call('GET', `/${KEY}.txt`, { token: null });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.text, KEY);
            assert.strictEqual((await k.call('GET', '/other-key.txt', { token: null })).status, 404);
            assert.strictEqual(discovery.notify(k.app.locals.indexnow, k.app.locals.config), true);
            await indexnow.flush();
            assert.strictEqual(sent.length, 1);
            assert.strictEqual(sent[0].key, KEY);
            assert.strictEqual(sent[0].keyLocation, `https://run.test/${KEY}.txt`);
            // The public pages in sitemap order, /workflows (plan new 337) among them.
            assert.deepStrictEqual(sent[0].urlList.slice(0, 4), ['https://run.test/', 'https://run.test/workflows', 'https://run.test/updates', 'https://run.test/terms']);
            assert.ok(sent[0].urlList.every((u) => !/\/api\/|\/internal\//.test(u)));
        });
    } finally {
        await k.close();
    }
    done();
})();
