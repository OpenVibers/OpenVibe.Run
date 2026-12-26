'use strict';
/**
 * /workflows (plan new 337): the public catalogue of the plays Run lists. Each card carries the same versioned
 * agents.play@1 document GET /api/v1/plays answers, says whether this deployment can run it now (the job loop, the
 * dispatcher, the matchmaker) and what it needs, offers a start call only when one would run and only in a shape this
 * deployment accepts, and says how it is billed without passing a provider's rental quote off as the customer's price.
 * It is a crawlable page of the site: in the navbar, the sitemap, llms.txt and as a Markdown twin.
 */
const assert = require('assert');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { NAV_LINKS } = require('../server/web/home');
const { validStart } = require('../server/races/service');

const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const page = async (t) => unesc((await t.call('GET', '/workflows', { token: null, headers: { Accept: 'text/html' } })).text);
const startCode = (html) => {
    const m = /<code class="language-bash">((?:curl -X POST|jq -n)[\s\S]*?)<\/code>/.exec(html);
    return m ? m[1] : null;
};
const ENTRANTS = ['model:gpt-5-mini', 'model:glm-5.3'];
// A deployment that can send a race's linux sides to a machine: the job loop on and Run's Network client set (Bot).
const LIVE = { RUN_JOBS: 'on', OV_OAUTH_CLIENT_SECRET: crypto.randomBytes(12).toString('hex') };

/** POST /api/v1/races as a first-party service acting for a project admin, the way the card says. */
async function startRace(t, body) {
    const project = ids.newId('project');
    const person = ids.newId('user');
    t.network.members.set(`${project} ${person}`, { role: 'admin' });
    return t.call('POST', '/api/v1/races', {
        body, token: t.network.signService({ sub: 'svc:compare', cap: ['run.job.submit'] }),
        headers: { 'X-OV-Subject': person, 'X-OV-Project': project },
    });
}

(async () => {
    // The test default: the job loop off, no Network client (no Bot dispatcher), no matchmaker entrants.
    const t = await boot();
    try {
        await check('GET /workflows lists each play Run lists, with the same document the API answers', async () => {
            const api = await t.call('GET', '/api/v1/plays', { token: t.network.signService({ sub: 'svc:compare', cap: ['run.job.list'] }) });
            assert.strictEqual(api.status, 200, api.text);
            const r = await t.call('GET', '/workflows', { token: null, headers: { Accept: 'text/html' } });
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /text\/html/);
            assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
            assert.match(r.text, /<title>Workflows you can run · OpenVibe\.Run<\/title>/);
            assert.ok(api.json.plays.length >= 1, 'Run lists at least the race');
            const docs = [...r.text.matchAll(/<code class="language-json">([\s\S]*?)<\/code>/g)].map((m) => JSON.parse(unesc(m[1])));
            // A creation workflow's card also carries its blueprint (it has KNOWS; a play does not).
            assert.deepStrictEqual(docs.filter((d) => !d.knows), api.json.plays, 'one card per listed play, carrying the very document the API answers');
            for (const play of api.json.plays) {
                assert.ok(r.text.includes(`id="${play.id}"`), `${play.id} has its own anchor`);
                assert.ok(r.text.includes(`Version ${play.version}.`), `${play.id} says its version`);
            }
            assert.ok(!/coming soon|placeholder/i.test(r.text), 'no placeholder copy');
        });

        await check('availability-and-start: with the job loop and the dispatcher off, the card says the race cannot run here and offers no start call', async () => {
            assert.strictEqual(t.app.locals.config.jobs.enabled, false);
            assert.strictEqual(t.app.locals.dispatch.places('linux'), false, 'no Network client: Bot cannot be called');
            const html = await page(t);
            assert.ok(html.includes('Not available on this deployment now'), 'says it plainly');
            assert.ok(html.includes('the job loop is off on this deployment'), 'names the job loop');
            assert.ok(html.includes('no dispatcher can send a linux job to a machine here'), 'names the dispatcher');
            assert.ok(!/works today|Can run on this deployment/i.test(html), 'promises nothing it cannot run');
            assert.strictEqual(startCode(html), null, 'no start call for a race that would only wait queued');
            assert.ok(html.includes('A linux machine online for each side'), 'states the machine it needs');
            assert.ok(html.includes('the matchmaker is not set up here'), 'states the entrants it needs');
            const md = await t.call('GET', '/workflows', { token: null, headers: { Accept: 'text/markdown' } });
            assert.match(md.headers.get('content-type') || '', /^text\/markdown/);
            assert.ok(md.text.includes('Not available on this deployment now'), 'the Markdown twin says the same');
        });

        await check('price-authority: the card says how a race is billed and that no amount or currency is stated, never a rental quote as its price', async () => {
            const html = await page(t);
            assert.ok(!html.includes('/api/v1/compute/offers'), 'no link to the compute broker\'s rental quotes');
            assert.ok(!/price per hour|per hour now/i.test(html), 'no hourly figure offered as the customer price');
            assert.ok(html.includes('How it is billed'), 'a billing item, not a price item');
            assert.ok(html.includes('billed for the seconds it runs, measured by the machine\'s link and charged by OpenVibe.Billing'), 'who meters and who charges');
            assert.ok(html.includes('Run does not set that rate and cannot state it, so no amount or currency is given here'), 'the amount is said to be unstated');
            assert.ok(html.includes('(5 minutes in all if you give none)'), 'the default wall time the race service enforces');
            assert.ok(!/[$€£]\s?\d|\b(USD|EUR)\b/.test(html.replace(/<code[\s\S]*?<\/code>/g, '')), 'no amount in any currency');
        });

        await check('creation: the Blog post workflow is listed next to the race, with its form, model, tools and destination from its blueprint', async () => {
            const api = await t.call('GET', '/api/v1/plays', { token: t.network.signService({ sub: 'svc:compare', cap: ['run.job.list'] }) });
            assert.deepStrictEqual(api.json.plays.map((p) => p.id), ['race', 'blog-post'], 'the API lists it after the race');
            const html = await page(t);
            const at = html.indexOf('id="blog-post"');
            assert.ok(at > html.indexOf('id="race"') && html.indexOf('id="race"') > 0, 'its own card, after the race');
            const blog = html.slice(at);
            for (const words of ['What you fill in', 'Your blog: its handle on OpenVibe.Blog.', 'Length (optional): one of short, medium, long; medium if you leave it.',
                'The cheapest medium-size model that can do it', 'Uses blog_draft, to have your blog write a draft from them, never publishing it (asks you first each time).',
                'Where it goes', 'Nothing is published until you read it there and publish it.', 'The reviewer checks the writer against this bar: on the topic asked', '2 roles: Writer, Reviewer.',
                'It passed the review every workflow passes before Run lists it, whoever wrote it']) assert.ok(blog.includes(words), words);
            assert.ok(blog.includes('Not open to start yet'), 'says it cannot be started here yet');
            assert.ok(!/curl -X POST[^<]*blog/.test(blog), 'no start call for a workflow Run cannot start');
            const docs = [...blog.matchAll(/<code class="language-json">([\s\S]*?)<\/code>/g)].map((m) => JSON.parse(unesc(m[1])));
            const bp = docs.find((d) => d.knows);
            assert.ok(bp, 'carries its blueprint');
            assert.strictEqual(bp.id, 'bp_run-blog-post');
            assert.strictEqual(docs.find((d) => d.id === 'blog-post').roles.find((r) => r.id === 'writer').agent, 'bp_run-blog-post@1', 'the play runs that blueprint');
        });

        await check('the page is crawlable: in the navbar, the sitemap, llms.txt and as Markdown', async () => {
            assert.ok(NAV_LINKS.some((l) => l.href === '/workflows'), 'a navbar row');
            assert.match((await t.call('GET', '/sitemap.xml', { token: null })).text, /<loc>http:\/\/run\.test\/workflows<\/loc>/);
            assert.ok((await t.call('GET', '/llms.txt', { token: null })).text.includes('http://run.test/workflows'));
            const md = await t.call('GET', '/workflows', { token: null, headers: { Accept: 'text/markdown' } });
            assert.ok(md.text.includes('Race'), 'the twin carries the cards');
        });
    } finally { await t.close(); }

    // A deployment that can run races and whose matchmaker can pair: the sample is the matchmaker call, and it starts one.
    const live = await boot({ env: { ...LIVE, RUN_RACE_ENTRANTS: ENTRANTS.join(',') } });
    try {
        await check('availability-and-start: with the dispatcher on and a matchmaker, the card says so and its start call starts a race', async () => {
            assert.strictEqual(live.app.locals.dispatch.places('linux'), true);
            const html = await page(live);
            assert.ok(html.includes('Can run on this deployment now'), html);
            assert.ok(!html.includes('Not available on this deployment now'));
            const code = startCode(html);
            assert.ok(code && code.startsWith('curl -X POST http://run.test/api/v1/races'), 'the start call');
            for (const h of ['Authorization: Bearer $SERVICE_TOKEN', 'X-OV-Subject: $PERSON_ID', 'X-OV-Project: $PROJECT_ID']) assert.ok(code.includes(h), h);
            assert.ok(html.includes('run.job.submit') && html.includes('run.job.list'), 'names the capability each call needs');
            const body = JSON.parse(/-d '([\s\S]*?)'/.exec(code)[1]);
            assert.strictEqual(body.matchmaker, true);
            const r = await startRace(live, body);
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(r.json.sides.length, 2, 'the matchmaker paired two entrants');
        });
    } finally { await live.close(); }

    // A deployment that can run races but has no matchmaker: matchmaker: true would be refused, so the card names entrants.
    const unpaired = await boot({ env: LIVE });
    try {
        await check('availability-and-start: without a matchmaker the start call names the entrants, and that body starts a race', async () => {
            const html = await page(unpaired);
            assert.ok(html.includes('Can run on this deployment now'));
            assert.ok(html.includes('the matchmaker is not set up here'), 'says why entrants must be named');
            const code = startCode(html);
            assert.ok(code && code.startsWith('jq -n --arg a "$ENTRANT_A" --arg b "$ENTRANT_B"'), code);
            assert.ok(!code.includes('matchmaker'), 'never the call this deployment refuses');
            const refused = await startRace(unpaired, { prompt: 'Write a haiku about rain', kind: 'chat', matchmaker: true, budget: { wall_ms: 300000 } });
            assert.strictEqual(refused.status, 422, 'the matchmaker call is refused here');
            assert.strictEqual(refused.json.code, 'run.race_matchmaker_unavailable');
            // The jq program, with the person's two entrants in place of $a and $b, is the body sent.
            const program = /'(\{[\s\S]*?\})'/.exec(code)[1];
            const asJson = program.replace(/\$a/, JSON.stringify(ENTRANTS[0])).replace(/\$b/, JSON.stringify(ENTRANTS[1]))
                .replace(/([{,]\s*)([a-z_]+):/g, '$1"$2":');
            const body = JSON.parse(asJson);
            assert.doesNotThrow(() => validStart(body));
            const r = await startRace(unpaired, body);
            assert.strictEqual(r.status, 201, r.text);
        });
    } finally { await unpaired.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
