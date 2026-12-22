'use strict';
/**
 * /workflows (plan new 337): the public catalogue is the plays Run really runs. Each card carries the same versioned
 * agents.play@1 document GET /api/v1/plays answers, the price from the limits the race service enforces, the call that
 * starts it with the token and capability it needs, and a link to the live hourly offers. It is a crawlable page of
 * the site: in the navbar, the sitemap, llms.txt and as a Markdown twin.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { NAV_LINKS } = require('../server/web/home');
const { validStart } = require('../server/races/service');

const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

(async () => {
    const t = await boot();
    try {
        await check('GET /workflows lists each play Run runs, with the same document the API answers', async () => {
            const api = await t.call('GET', '/api/v1/plays', { token: t.network.signService({ sub: 'svc:compare', cap: ['run.job.list'] }) });
            assert.strictEqual(api.status, 200, api.text);
            const r = await t.call('GET', '/workflows', { token: null, headers: { Accept: 'text/html' } });
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /text\/html/);
            assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
            assert.match(r.text, /<title>Workflows you can run · OpenVibe\.Run<\/title>/);
            assert.ok(api.json.plays.length >= 1, 'Run lists at least the race');
            const docs = [...r.text.matchAll(/<code class="language-json">([\s\S]*?)<\/code>/g)].map((m) => JSON.parse(unesc(m[1])));
            assert.deepStrictEqual(docs, api.json.plays, 'one card per listed play, carrying the very document the API answers');
            for (const play of api.json.plays) {
                assert.ok(r.text.includes(`id="${play.id}"`), `${play.id} has its own anchor`);
                assert.ok(r.text.includes(`Version ${play.version}.`), `${play.id} says its version`);
            }
            assert.ok(!/coming soon|placeholder/i.test(r.text), 'no placeholder copy');
        });
        await check('the race card states its price from the enforced limits and shows the authorized start call', async () => {
            const html = unesc((await t.call('GET', '/workflows', { token: null })).text);
            assert.ok(html.includes('billed for the seconds it runs'), 'priced per second run');
            assert.ok(html.includes('(5 minutes in all if you give none)'), 'the default wall time the race service enforces');
            assert.ok(html.includes('href="http://run.test/api/v1/compute/offers?kind=linux"'), 'the live hourly price of the machine it runs on');
            const start = /<code class="language-bash">(curl -X POST http:\/\/run\.test\/api\/v1\/races[\s\S]*?)<\/code>/.exec(html);
            assert.ok(start, 'the start call');
            for (const h of ['Authorization: Bearer $SERVICE_TOKEN', 'X-OV-Subject: $PERSON_ID', 'X-OV-Project: $PROJECT_ID']) assert.ok(start[1].includes(h), h);
            assert.ok(html.includes('run.job.submit') && html.includes('run.job.list'), 'names the capability each call needs');
            const body = JSON.parse(/-d '([\s\S]*?)'/.exec(start[1])[1]);
            assert.doesNotThrow(() => validStart(body), 'the sample body is one POST /races accepts');
        });
        await check('the page is crawlable: in the navbar, the sitemap, llms.txt and as Markdown', async () => {
            assert.ok(NAV_LINKS.some((l) => l.href === '/workflows'), 'a navbar row');
            assert.match((await t.call('GET', '/sitemap.xml', { token: null })).text, /<loc>http:\/\/run\.test\/workflows<\/loc>/);
            assert.ok((await t.call('GET', '/llms.txt', { token: null })).text.includes('http://run.test/workflows'));
            const md = await t.call('GET', '/workflows', { token: null, headers: { Accept: 'text/markdown' } });
            assert.match(md.headers.get('content-type') || '', /^text\/markdown/);
            assert.ok(md.text.includes('Race'), 'the twin carries the cards');
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
