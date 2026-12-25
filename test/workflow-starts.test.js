'use strict';
/**
 * Starting a creation workflow (plan new 337): POST /api/v1/workflows/:id/runs turns the Blog post blueprint's
 * filled-in form into one run of its Writer role, and the /workflows card shows that call. Off unless
 * RUN_WORKFLOW_STARTS is on; a person starts it through a service acting for them; a repeat of the same
 * Idempotency-Key answers the first run, never a second one.
 *
 *   node test/workflow-starts.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const { ids } = contracts;
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const page = async (t) => unesc((await t.call('GET', '/workflows', { token: null, headers: { Accept: 'text/html' } })).text);
const blogCard = (html) => html.slice(html.indexOf('id="blog-post"'));
const startCode = (html) => (/<code class="language-bash">(jq -n[\s\S]*?\/api\/v1\/workflows\/[\s\S]*?)<\/code>/.exec(html) || [])[1] || null;
// A deployment that can send a linux job to a machine: the job loop on and Run's Network client set (Bot).
const LIVE = { RUN_JOBS: 'on', OV_OAUTH_CLIENT_SECRET: crypto.randomBytes(12).toString('hex') };
const FORM = { blog: 'ada', topic: 'Why rain smells the way it does', length: 'short' };

function people(t) {
    const project = ids.newId('project');
    const person = ids.newId('user');
    t.network.members.set(`${project} ${person}`, { role: 'admin' });
    const as = (headers = {}) => ({
        token: t.network.signService({ sub: 'svc:blog', cap: ['run.job.submit'] }),
        headers: { 'X-OV-Subject': person, 'X-OV-Project': project, ...headers },
    });
    const start = (body, headers, id = 'blog-post') => t.call('POST', `/api/v1/workflows/${id}/runs`, { body, ...as(headers) });
    const rows = () => t.db.many('SELECT * FROM run_jobs WHERE project_id = $1 ORDER BY id', [project]);
    return { project, person, start, rows };
}

(async () => {
    // The default: starts are off, whatever else this deployment can do.
    const off = await boot({ env: LIVE });
    try {
        await check('off by default: the route answers 404 run.workflow_not_open, makes no job, and the card offers no start call', async () => {
            assert.strictEqual(off.config.workflows.starts, false);
            const p = people(off);
            const r = await p.start({ inputs: FORM }, { 'Idempotency-Key': 'k1' });
            assert.strictEqual(r.status, 404, r.text);
            assert.strictEqual(r.json.code, 'run.workflow_not_open');
            assert.strictEqual((await p.rows()).length, 0, 'no job when starts are off');
            const card = blogCard(await page(off));
            assert.ok(card.includes('Not open to start yet: starting workflows is off on this deployment.'), 'says so');
            assert.strictEqual(startCode(card), null, 'no start call');
        });
    } finally { await off.close(); }

    // The drain's flag file (server/drain.js) is named but absent: starts are admitted until a check creates it.
    const flag = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'run-workflow-drain-')), 'drain');
    const t = await boot({ env: { ...LIVE, RUN_WORKFLOW_STARTS: 'on', RUN_DRAIN_FILE: flag } });
    try {
        let body;
        await check('the card shows the start call, and that call starts one run of the Writer role from the form', async () => {
            const card = blogCard(await page(t));
            assert.ok(card.includes('Can start on this deployment now: your form starts the writer\'s run on a linux machine.'), card.slice(0, 600));
            const code = startCode(card);
            assert.ok(code, 'a start call on the card');
            assert.ok(code.includes('curl -X POST http://run.test/api/v1/workflows/blog-post/runs'), code);
            for (const h of ['Authorization: Bearer $SERVICE_TOKEN', 'X-OV-Subject: $PERSON_ID', 'X-OV-Project: $PROJECT_ID', 'Idempotency-Key: $ONE_KEY_PER_START']) assert.ok(code.includes(h), h);
            // The jq program with the person's own words in place of $blog and $topic is the body the card sends.
            const program = /'(\{[\s\S]*?\})'/.exec(code)[1];
            body = JSON.parse(program.replace('$blog', JSON.stringify(FORM.blog)).replace('$topic', JSON.stringify(FORM.topic))
                .replace(/([{,]\s*)([a-z_]+):/g, '$1"$2":'));
            assert.deepStrictEqual(body, { inputs: { blog: FORM.blog, topic: FORM.topic, length: 'medium' } });

            const p = people(t);
            const r = await p.start(body, { 'Idempotency-Key': 'first' });
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(r.json.created, true);
            assert.deepStrictEqual(r.json.workflow, { play: 'blog-post', version: 1, role: 'writer', phase: 'write', blueprint: 'bp_run-blog-post@1' });
            assert.ok(contracts.validate('run.job-read-result@1', r.json.job).valid, JSON.stringify(r.json.job));
            const [row] = await p.rows();
            assert.strictEqual(row.id, r.json.job.id);
            assert.strictEqual(row.class, 'linux');
            assert.strictEqual(row.requester, `user:${p.person}`);
            assert.strictEqual(row.via, 'service:blog');
            const a = row.job.args;
            assert.strictEqual(a.role, 'writer');
            assert.strictEqual(a.blueprint, 'bp_run-blog-post@1');
            assert.deepStrictEqual(a.destination, { site: 'blog', tool: 'ov:blog.blog_draft' });
            assert.ok(contracts.validate('agents.run-start@1', a.start).valid, JSON.stringify(a.start));
            assert.strictEqual(a.start.play, 'blog-post');
            assert.strictEqual(a.start.blueprint, 'bp_run-blog-post@1', 'a run of this version once, not an install');
            assert.ok(a.start.text.includes(`What it is about: ${FORM.topic}`), a.start.text);
            assert.ok(a.loop.system.includes(`on the blog ${FORM.blog} about: ${FORM.topic}`), 'the form fills the instructions');
            assert.ok(a.loop.tools.length && a.loop.tools.every((tool) => tool.mode === 'ask'), 'every tool asks first');
            // Money: the SDK's cap for a run without an install (5¢), and the Writer gets only its 70 % share of it.
            assert.strictEqual(a.start.budget.usd, 0.035, JSON.stringify(a.start.budget));
            assert.deepStrictEqual(a.loop.budget, a.start.budget);
            assert.strictEqual(a.start.budget.seconds, 420);
            assert.strictEqual(row.job.limits.wall_ms, 420_000, 'the job runs no longer than the Writer\'s share');
            assert.strictEqual((await t.outboxRows('run.job.queued', row.id)).length, 1, 'one queued event');
        });

        await check('twice: the same Idempotency-Key sent twice at once makes one run; other words under that key are 409', async () => {
            const p = people(t);
            const [x, y] = await Promise.all([p.start({ inputs: FORM }, { 'Idempotency-Key': 'twice' }), p.start({ inputs: FORM }, { 'Idempotency-Key': 'twice' })]);
            assert.deepStrictEqual([x.status, y.status].sort(), [200, 201], `${x.text} ${y.text}`);
            assert.strictEqual(x.json.job.id, y.json.job.id);
            const late = await p.start({ inputs: FORM }, { 'Idempotency-Key': 'twice' });
            assert.strictEqual(late.status, 200, 'a late retry answers the first run');
            assert.strictEqual(late.json.created, false);
            assert.strictEqual(late.json.job.id, x.json.job.id);
            assert.strictEqual((await p.rows()).length, 1, 'one job');
            assert.strictEqual((await t.outboxRows('run.job.queued', x.json.job.id)).length, 1, 'one queued event');
            const other = await p.start({ inputs: { ...FORM, topic: 'Something else' } }, { 'Idempotency-Key': 'twice' });
            assert.strictEqual(other.status, 409, other.text);
            assert.strictEqual(other.json.code, 'run.idempotency.conflict');
        });

        await check('a model the person picks wins over the blueprint\'s pick', async () => {
            const p = people(t);
            const r = await p.start({ inputs: FORM, model: { id: 'glm-5.3', source: 'openvibe' } });
            assert.strictEqual(r.status, 201, r.text);
            const [row] = await p.rows();
            assert.deepStrictEqual(row.job.args.start.model, { id: 'glm-5.3', source: 'openvibe' });
            assert.strictEqual(row.job.args.dispatch.pin, 'glm-5.3');
        });

        await check('a form that is not filled in right, or a body that is not one, is refused before any job exists', async () => {
            const p = people(t);
            const cases = [
                [{ inputs: { blog: 'ada' } }, 422, 'run.invalid_input', '/inputs/topic'],
                [{ inputs: { ...FORM, length: 'huge' } }, 422, 'run.invalid_input', '/inputs/length'],
                [{ inputs: { ...FORM, publish: true } }, 422, 'run.invalid_input', '/inputs/publish'],
                [{ inputs: FORM, budget: { usd: 5 } }, 400, 'run.invalid_request', 'budget'],
                [{ inputs: 'ada' }, 400, 'run.invalid_request', 'inputs'],
                [{ inputs: FORM, model: { id: 'x', price: 0 } }, 400, 'run.invalid_request', '/model'],
            ];
            for (const [b, status, code, words] of cases) {
                const r = await p.start(b);
                assert.strictEqual(r.status, status, `${JSON.stringify(b)}: ${r.text}`);
                assert.strictEqual(r.json.code, code);
                assert.ok(r.text.includes(words), `${words} in ${r.text}`);
            }
            assert.strictEqual((await p.rows()).length, 0, 'no job from a refused start');
        });

        await check('a field sent as null, an object or a list is 422 and makes no job, never a run on the words "null"', async () => {
            const p = people(t);
            for (const topic of [null, { about: 'rain' }, ['rain', 'smell']]) {
                const r = await p.start({ inputs: { ...FORM, topic } });
                assert.strictEqual(r.status, 422, `${JSON.stringify(topic)}: ${r.text}`);
                assert.strictEqual(r.json.code, 'run.invalid_input');
                assert.deepStrictEqual(r.json.errors.map((e) => e.at), ['/inputs/topic'], r.text);
            }
            assert.strictEqual((await p.rows()).length, 0, 'no job from a field that is not words');
        });

        await check('an Idempotency-Key too long once kept as workflow:<id>:<key> is 422 before any job; the longest that fits starts and reads back', async () => {
            const p = people(t);
            for (const n of [110, 128]) {
                const r = await p.start({ inputs: FORM }, { 'Idempotency-Key': 'k'.repeat(n) });
                assert.strictEqual(r.status, 422, `${n}: ${r.text}`);
                assert.strictEqual(r.json.code, 'run.invalid_input');
                assert.ok(r.text.includes('at most 109 characters'), r.text);
            }
            assert.strictEqual((await p.rows()).length, 0, 'no job is stored and queued under a key its read result cannot hold');
            const fits = 'k'.repeat(109);
            const r = await p.start({ inputs: FORM }, { 'Idempotency-Key': fits });
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(r.json.job.idempotency_key, `workflow:blog-post:${fits}`);
            const again = await p.start({ inputs: FORM }, { 'Idempotency-Key': fits });
            assert.strictEqual(again.status, 200, again.text);
            const read = await t.call('GET', `/api/v1/jobs/${r.json.job.id}`, {
                token: t.network.signService({ sub: 'svc:blog', cap: ['run.job.read'] }),
                headers: { 'X-OV-Subject': p.person, 'X-OV-Project': p.project },
            });
            assert.strictEqual(read.status, 200, read.text);
        });

        await check('only a person, through a service acting for them, starts a listed creation workflow', async () => {
            const project = ids.newId('project');
            const self = await t.call('POST', '/api/v1/workflows/blog-post/runs', {
                body: { inputs: FORM }, token: t.network.signService({ sub: 'svc:blog', cap: ['run.job.submit'], project_id: project }),
            });
            assert.strictEqual(self.status, 403, self.text);
            assert.strictEqual(self.json.code, 'run.workflow_person_required');
            const noCap = await t.call('POST', '/api/v1/workflows/blog-post/runs', { body: { inputs: FORM }, cap: ['run.job.read'], project });
            assert.strictEqual(noCap.status, 403, noCap.text);
            const p = people(t);
            for (const id of ['race', 'nope']) {
                const r = await p.start({ inputs: FORM }, {}, id);
                assert.strictEqual(r.status, 404, r.text);
                assert.strictEqual(r.json.code, 'run.workflow_not_found');
            }
            assert.strictEqual(await t.db.value('SELECT count(*)::int FROM run_jobs WHERE project_id = $1', [project]), 0);
        });

        await check('while Run drains for an update, a new start is 503 run.draining and makes no job; a repeat still answers its run', async () => {
            const p = people(t);
            const first = await p.start({ inputs: FORM }, { 'Idempotency-Key': 'before-drain' });
            assert.strictEqual(first.status, 201, first.text);
            fs.writeFileSync(flag, '');
            try {
                const r = await p.start({ inputs: FORM }, { 'Idempotency-Key': 'during-drain' });
                assert.strictEqual(r.status, 503, r.text);
                assert.strictEqual(r.json.code, 'run.draining');
                assert.strictEqual(r.headers.get('retry-after'), '60');
                assert.deepStrictEqual((await p.rows()).map((row) => row.id), [first.json.job.id], 'no job written while draining');
                const again = await p.start({ inputs: FORM }, { 'Idempotency-Key': 'before-drain' });
                assert.strictEqual(again.status, 200, again.text);
                assert.strictEqual(again.json.job.id, first.json.job.id);
                assert.strictEqual(t.app.locals.drain.status().pending, 0, 'the refused start is no longer pending');
            } finally { fs.rmSync(flag, { force: true }); }
            const after = await p.start({ inputs: FORM }, { 'Idempotency-Key': 'during-drain' });
            assert.strictEqual(after.status, 201, 'the refused key was never taken: the same start is admitted after the drain');
        });

        await check('turned off while running: the next start is refused and the card drops the call at once', async () => {
            t.config.workflows.starts = false;
            try {
                const p = people(t);
                const r = await p.start({ inputs: FORM });
                assert.strictEqual(r.status, 404, r.text);
                assert.strictEqual(r.json.code, 'run.workflow_not_open');
                assert.strictEqual((await p.rows()).length, 0);
                assert.strictEqual(startCode(blogCard(await page(t))), null);
            } finally { t.config.workflows.starts = true; }
        });
    } finally { await t.close(); }

    // Starts on, but nothing can send a linux job to a machine: the card says why and offers no call.
    const idle = await boot({ env: { RUN_WORKFLOW_STARTS: 'on' } });
    try {
        await check('starts on but no machine can take the job: the card says why and shows no start call', async () => {
            const card = blogCard(await page(idle));
            assert.ok(card.includes('Not available on this deployment now: the job loop is off on this deployment'), card.slice(0, 600));
            assert.strictEqual(startCode(card), null);
        });
    } finally { await idle.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
