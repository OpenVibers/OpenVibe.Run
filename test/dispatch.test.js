'use strict';
/**
 * The dispatcher bridge (plan T14 steps 6 and 7): a submitted job is placed on a node from the Fabric offers
 * (the stub Network's registry + openvibe-sdk/placement), sent to OpenVibe.Bot once, mirrored from Bot's own
 * record, streamed, cancelled and expired — all against an in-process fake Bot that verifies the Network
 * service token Run mints for it (audience openvibe.bot, capability bot.job.dispatch).
 *
 *   node test/dispatch.test.js
 *
 * The fake Bot is a real HTTP server (not a fetch stub), so Run's token client, its Authorization header,
 * its timeouts and Bot's 404/409 answers travel the wire the way they will in production, and the token
 * cache is observable (the stub Network counts its /oauth/token calls). The job loop is driven by hand
 * (RUN_JOBS=off) except where a test starts it on purpose.
 */
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const contracts = require('openvibe-contracts');
const { serviceAuth, capabilities, ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const DEVICE = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2X';   // the device Bot dispatches to (offer.node_id)
const OTHER_DEVICE = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2XQ';
const PROJECT = () => ids.newId('project');

/** A contract-valid platform.resource-offer@1 for a paired Link advertising worker:<class>. */
function offer(over = {}) {
    return {
        offer_id: 'off_node_01',
        kind: 'node',
        node_id: DEVICE,
        region: 'eu-west',
        cell: 'wnam-1',
        trust: 'first-party',
        capabilities: ['node:http', 'worker:function'],
        health: { status: 'up', checked_at: new Date().toISOString() },
        pricing: { model: 'prepaid' },
        updated_at: new Date().toISOString(),
        ...over,
    };
}

/**
 * A fake OpenVibe.Bot: its three job routes, a device registry and a job record shaped like
 * server/jobs/index.js presentJob(). Every call is verified to carry Run's service token for audience
 * openvibe.bot holding bot.job.dispatch — the real auth path, not a bypass. The Network keys it verifies
 * against are handed to it after boot() (useNetwork).
 */
async function startFakeBot() {
    const keys = { publicPem: null, issuer: null };
    const devices = new Map([[DEVICE, { classes: ['function'] }]]);
    const jobs = new Map();
    const calls = [];
    const mode = { exitOnCancel: true };
    const chunkSeq = new Map();

    const present = (row) => ({
        id: row.id, node_id: row.node_id, class: row.class, state: row.state,
        project_id: row.project_id, subject: row.subject, provider: row.provider,
        cancel_requested: row.cancel_requested, fault_code: row.fault_code ?? null, fault_detail: row.fault_detail ?? null,
        sent_at: row.sent_at ?? null, started_ms: row.started_ms ?? null, finished_at: row.finished_at ?? null,
        exit_reason: row.exit_reason ?? null, exit_code: row.exit_code ?? null, wall_ms: row.wall_ms ?? null,
        usage_read: row.usage_read ?? 0, result: row.result ?? null, job: row.job,
        created_at: row.created_at, updated_at: row.updated_at,
    });
    const stdoutOf = (row) => {
        const chunks = row.chunks || [];
        return {
            text: chunks.map((c) => c.chunk).join(''), first_seq: chunks.length ? chunks[0].seq : null,
            last_seq: chunks.length ? chunks[chunks.length - 1].seq : null, truncated: false,
        };
    };
    const body = (req) => new Promise((resolve) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : null); } catch { resolve(null); } });
    });

    const server = http.createServer(async (req, res) => {
        const answer = (status, doc) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(doc)); };
        const url = new URL(req.url, 'http://bot.test');
        if (url.pathname === '/api/health') return answer(200, { ok: true, service: 'bot' });
        const parts = url.pathname.split('/').filter(Boolean);   // api v1 jobs [id] [cancel]
        const auth = String(req.headers.authorization || '');
        if (!auth.startsWith('Bearer ')) return answer(401, { code: 'bot.sign_in', detail: 'sign in to do that' });
        const verified = serviceAuth.verifyServiceToken(auth.slice(7).trim(), { publicKey: keys.publicPem, issuer: keys.issuer, audience: 'openvibe.bot' });
        if (!verified.ok) return answer(401, { code: verified.code, detail: verified.reason });
        if (!capabilities.grants(verified.claims.cap, 'bot.job.dispatch')) return answer(403, { code: 'capability.denied', detail: 'bot.job.dispatch not granted' });
        if (verified.claims.sub !== 'svc:run') return answer(403, { code: 'bot.forbidden', detail: 'job dispatch is Run\'s' });

        if (req.method === 'POST' && url.pathname === '/api/v1/jobs') {
            const doc = await body(req);
            calls.push({ method: 'POST', path: url.pathname, body: doc, claims: verified.claims });
            if (!doc || !doc.project_id) return answer(422, { code: 'bot.invalid_input', detail: 'project_id is required (Run is the payer)' });
            const device = devices.get(doc.node_id);
            if (!device) return answer(404, { code: 'bot.device_not_found', detail: 'no such device, or it is revoked' });
            if (!device.classes.includes(doc.job && doc.job.class)) return answer(409, { code: 'bot.class_unadvertised', detail: `the device does not advertise the runtime class ${doc.job && doc.job.class}` });
            const known = jobs.get(doc.job.id);
            if (known) return answer(201, { job: present(known), sent: false });   // Bot's dispatch is idempotent by job id
            const now = Date.now();
            const row = { ...doc, id: doc.job.id, class: doc.job.class, state: 'queued', cancel_requested: false, created_at: now, updated_at: now, chunks: [] };
            row.sent_at = device.connected === false ? null : now;
            jobs.set(row.id, row);
            // A test hook: what happens on the wire between Bot taking the frame and Run recording it.
            if (mode.onDispatch) await mode.onDispatch(doc);
            return answer(201, { job: present(row), sent: row.sent_at != null });
        }
        if (parts[0] === 'api' && parts[1] === 'v1' && parts[2] === 'jobs' && parts[3]) {
            const row = jobs.get(parts[3]);
            if (req.method === 'POST' && parts[4] === 'cancel') {
                calls.push({ method: 'POST', path: url.pathname, claims: verified.claims });
                if (!row) return answer(404, { code: 'bot.job_not_found', detail: 'no such job' });
                row.cancel_requested = true;
                row.updated_at = Date.now();
                const sent = row.sent_at != null && row.exit_reason == null;
                // Bot's own cancel (server/jobs/dispatch.js): a job its node has not started is cancelled at once, and the
                // node's job_exit still settles it later (it may even start first). No exit_reason, no finished_at yet.
                if (mode.provisionalCancel && row.started_ms == null && row.exit_reason == null) row.state = 'cancelled';
                // A killed process has no exit status: job_exit cancelled carries code null.
                else if (mode.exitOnCancel && row.exit_reason == null) finish(row, { reason: 'cancelled', code: null });
                return answer(200, { job: present(row), sent });
            }
            if (req.method === 'GET' && !parts[4]) {
                calls.push({ method: 'GET', path: url.pathname, claims: verified.claims });
                if (!row) return answer(404, { code: 'bot.job_not_found', detail: 'no such job' });
                return answer(200, { job: present(row), stdout: stdoutOf(row) });
            }
        }
        return answer(404, { code: 'bot.not_found', detail: 'no such route' });
    });

    /** job_started: the node's process started (Bot keeps the first started_ms). */
    function start(id, startedMs = Date.now()) {
        const row = jobs.get(id);
        row.started_ms = row.started_ms ?? startedMs;
        row.state = row.exit_reason == null ? 'running' : row.state;
        row.updated_at = Date.now();
    }
    /** job_stdout: one chunk, the job's own chunk_seq from 1. */
    function stdout(id, chunk) {
        const row = jobs.get(id);
        const seq = (chunkSeq.get(id) || 0) + 1;
        chunkSeq.set(id, seq);
        row.chunks.push({ seq, chunk });
    }
    /** job_exit: the end state and the metered wall clock (Bot is the meter). */
    function finish(row, { reason, code = 0, wallMs = 0, result = null, detail = null }) {
        row.state = reason === 'exited' && code === 0 ? 'succeeded' : reason === 'cancelled' ? 'cancelled' : reason === 'ttl' ? 'expired' : 'failed';
        row.exit_reason = reason; row.exit_code = code; row.wall_ms = wallMs; row.result = result;
        row.fault_detail = reason === 'failed' ? detail : null;   // Bot keeps job_exit.detail only on a failed exit
        row.usage_read = Math.ceil(wallMs / 1000);
        row.finished_at = Date.now(); row.updated_at = Date.now();
    }
    const exit = (id, opts) => finish(jobs.get(id), opts);
    /** Bot restarted without this job (or lost it): the job it once took is gone. */
    const forget = (id) => jobs.delete(id);
    const url = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));

    return {
        url, calls, devices, jobs, mode, start, stdout, exit, forget, present,
        /** The Network stub this Bot verifies Run's token against (after boot). */
        useNetwork: (network) => { keys.publicPem = network.publicPem; keys.issuer = network.issuer; },
        callsOf: (method, path) => calls.filter((c) => c.method === method && (!path || c.path === path)),
        close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
    };
}

async function main() {
    const bot = await startFakeBot();
    const t = await boot({
        env: {
            OV_OAUTH_CLIENT_SECRET: crypto.randomBytes(12).toString('hex'),
            RUN_BOT_URL: bot.url,
            RUN_OFFERS_TTL_MS: '0',                   // every tick reads the registry; the stub is local
            RUN_DISPATCH_UNKNOWN_POLLS: '3',
            RUN_JOBS: 'off',                          // the tests drive dispatch.poll() themselves
        },
    });
    bot.useNetwork(t.network);
    const submit = (over = {}, opts = {}) => t.submit(over, { sub: 'svc:builder', ...opts, project: opts.project || PROJECT() });
    const read = (id, project) => t.call('GET', `/api/v1/jobs/${id}`, { cap: ['run.job.read'], project, sub: 'svc:builder' });

    try {
        await check('the bridge is on: health and readiness say so', async () => {
            const health = await t.call('GET', '/api/health', { token: null });
            assert.strictEqual(health.json.dispatcher.enabled, true, health.text);
            assert.match(health.json.dispatcher.note, /openvibe\.bot/);
            assert.strictEqual(health.json.dispatcher.bot_url, bot.url);
            const ready = await t.call('GET', '/api/ready', { token: null });
            assert.strictEqual(ready.status, 200, ready.text);
            assert.strictEqual(ready.json.checks.bot.status, 'ok', ready.text);       // Bot answers, and it is not required
            assert.strictEqual(ready.json.checks.bot.required, false);
            assert.ok(ready.json.poller, 'readiness reports the poller');
            assert.strictEqual(ready.json.poller.running, false);                    // nothing starts before start()
            assert.strictEqual(ready.json.jobs_active, 0);
        });

        await check('the poller starts and stops; nothing runs at module load', async () => {
            assert.strictEqual(t.dispatch.status().poller.ticks, 0);
            assert.strictEqual(t.dispatch.start().running, true);
            t.dispatch.stop();
            assert.strictEqual(t.dispatch.status().poller.running, false);
        });

        await check('a queued job is placed from the offers and sent to Bot exactly once', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const sentBefore = bot.callsOf('POST', '/api/v1/jobs').length;
            const job = await submit({}, { project });
            assert.strictEqual(job.state, 'queued');
            const first = await t.dispatch.poll();
            const mine = first.find((a) => a.job_id === job.id);
            assert.strictEqual(mine.state, 'placed');
            const sent = bot.callsOf('POST', '/api/v1/jobs');
            assert.strictEqual(sent.length, sentBefore + 1, JSON.stringify(sent.map((c) => c.body && c.body.job.id)));
            const call = sent[sent.length - 1];
            // The platform.job@1 body, the device the offer names, and Run's own project and requester.
            assert.strictEqual(call.body.node_id, DEVICE);
            assert.strictEqual(call.body.project_id, project);
            assert.strictEqual(call.body.subject, 'service:builder');
            assert.deepStrictEqual(call.claims.aud, ['openvibe.bot']);               // the audience Bot checks
            assert.deepStrictEqual(call.claims.cap, ['bot.job.dispatch']);
            assert.deepStrictEqual(call.body.job, {
                id: job.id, class: 'function', artifact: { name: 'thumbnail', version: '1.2.0' }, args: { width: 320 },
                ttl_ms: 30_000 + 600_000, limits: { wall_ms: 30_000, cpu_ms: 30_000, mem_bytes: 268_435_456 }, net: 'none', inputs: [],
            });
            assert.ok(contracts.validate('platform.job@1', call.body.job).valid);
            const read1 = await read(job.id, project);
            assert.strictEqual(read1.json.state, 'placed');
            assert.deepStrictEqual(read1.json.placement, { node: DEVICE, provider: null, region: 'eu-west' });
            assert.ok(read1.json.timings.placed_at);
            assert.strictEqual(read1.json.timings.started_at, null);
            assert.ok(contracts.validate('run.job-read-result@1', read1.json).valid, read1.text);
            assert.strictEqual((await t.outboxRows('run.job.queued', job.id)).length, 1);   // placed has no event of its own
            assert.strictEqual((await t.outboxRows('run.job.started', job.id)).length, 0);
            // It is sent once: the next polls only mirror what Bot answers.
            await t.dispatch.poll();
            await t.dispatch.poll();
            assert.strictEqual(bot.callsOf('POST', '/api/v1/jobs').length, sentBefore + 1, 'a placed job is never sent again');
        });

        await check('placed→running→succeeded mirrors with exactly one event each and Bot\'s meter', async () => {
            const project = PROJECT();
            const job = await submit({}, { project });
            await t.dispatch.poll();
            bot.start(job.id, Date.now());
            const running = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
            assert.strictEqual(running.state, 'running');
            const started = await t.outboxRows('run.job.started', job.id);
            assert.strictEqual(started.length, 1);
            assert.strictEqual(started[0].outbox_key, `run:${job.id}:running`);
            assert.strictEqual(started[0].payload.state, 'running');
            assert.strictEqual(started[0].payload.placement.node, DEVICE);
            assert.strictEqual(started[0].payload.timings.finished_at, null);
            assert.ok(contracts.validate('run.job.started@1', started[0].payload).valid, JSON.stringify(started[0].payload));

            const result = { thumb: 'med_01JAB2C3D4E5F6G7H8J9K0MNPS' };
            bot.exit(job.id, { reason: 'exited', code: 0, wallMs: 2350, result });
            const ended = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
            assert.strictEqual(ended.state, 'succeeded');
            const read1 = await read(job.id, project);
            assert.ok(contracts.validate('run.job-read-result@1', read1.json).valid, read1.text);
            assert.strictEqual(read1.json.state, 'succeeded');
            assert.deepStrictEqual(read1.json.exit, { reason: 'exited', code: 0 });
            assert.deepStrictEqual(read1.json.result, result);
            assert.deepStrictEqual(read1.json.usage, { seconds: 2.35, wall_ms: 2350, cpu_ms: null, mem_peak_bytes: null });
            assert.strictEqual(read1.json.error, null);
            const ok = await t.outboxRows('run.job.succeeded', job.id);
            assert.strictEqual(ok.length, 1);
            assert.strictEqual(ok[0].outbox_key, `run:${job.id}:succeeded`);
            assert.strictEqual(ok[0].payload.result, undefined);                     // the payload never carries the result
            assert.ok(contracts.validate('run.job.succeeded@1', ok[0].payload).valid);
            // Later polls change nothing: an end state never changes and its event is one row.
            await t.dispatch.poll();
            await t.dispatch.poll();
            assert.strictEqual((await t.outboxRows('run.job.succeeded', job.id)).length, 1);
            assert.strictEqual((await read(job.id, project)).json.state, 'succeeded');
        });

        await check('a non-zero exit mirrors failed with run.job.exit_nonzero; a killed job with run.job.limit', async () => {
            const project = PROJECT();
            const job = await submit({}, { project });
            await t.dispatch.poll();
            bot.start(job.id);
            await t.dispatch.poll();
            bot.exit(job.id, { reason: 'exited', code: 3, wallMs: 1200 });
            assert.strictEqual((await t.dispatch.poll()).find((a) => a.job_id === job.id).state, 'failed');
            const read1 = await read(job.id, project);
            assert.strictEqual(read1.json.state, 'failed');
            assert.deepStrictEqual(read1.json.exit, { reason: 'exited', code: 3 });
            assert.strictEqual(read1.json.error.code, 'run.job.exit_nonzero');
            assert.strictEqual(read1.json.usage.wall_ms, 1200);
            assert.ok(contracts.validate('run.job-read-result@1', read1.json).valid, read1.text);
            const rows = await t.outboxRows('run.job.failed', job.id);
            assert.strictEqual(rows.length, 1);
            assert.ok(contracts.validate('run.job.failed@1', rows[0].payload).valid);
            assert.strictEqual(rows[0].payload.error.code, 'run.job.exit_nonzero');

            const limited = await submit({}, { project: PROJECT() });
            await t.dispatch.poll();
            bot.start(limited.id);
            await t.dispatch.poll();
            bot.exit(limited.id, { reason: 'limit', code: null, wallMs: 5000 });
            await t.dispatch.poll();
            const read2 = await read(limited.id, await t.db.value('SELECT project_id FROM run_jobs WHERE id = $1', [limited.id]));
            assert.strictEqual(read2.json.state, 'failed');
            assert.strictEqual(read2.json.error.code, 'run.job.limit');               // job_exit reason limit
            assert.deepStrictEqual(read2.json.exit, { reason: 'limit', code: null });
        });

        await check('a job the worker could not run says why: Bot\'s fault_detail is the error detail', async () => {
            const project = PROJECT();
            const job = await submit({}, { project });
            await t.dispatch.poll();
            bot.exit(job.id, { reason: 'failed', code: null, wallMs: 0, detail: 'claude is not installed on this machine' });
            await t.dispatch.poll();
            const read1 = await read(job.id, project);
            assert.strictEqual(read1.json.state, 'failed');
            assert.strictEqual(read1.json.error.code, 'run.job.worker_failed');
            assert.strictEqual(read1.json.error.detail, 'claude is not installed on this machine');
            assert.ok(contracts.validate('run.job-read-result@1', read1.json).valid, read1.text);
            const rows = await t.outboxRows('run.job.failed', job.id);
            assert.ok(contracts.validate('run.job.failed@1', rows[0].payload).valid);
        });

        await check('the job\'s stdout reaches the SSE stream in order, with monotonic seq', async () => {
            const project = PROJECT();
            const job = await submit({}, { project });
            const s = await t.openStream(job.id, { project });
            const seed = await s.waitFor((e) => e.event === 'state');
            assert.strictEqual(seed.data.state, 'queued');
            await t.dispatch.poll();                                                 // placed
            const placed = await s.waitFor((e) => e.event === 'state' && e.data.state === 'placed');
            assert.ok(placed.data.seq > seed.data.seq);
            bot.start(job.id);
            bot.stdout(job.id, 'resized 1 of 1\n');
            await t.dispatch.poll();
            bot.stdout(job.id, 'done\n');
            await t.dispatch.poll();
            const out1 = await s.waitFor((e) => e.event === 'output' && e.data.chunk === 'resized 1 of 1\n');
            const out2 = await s.waitFor((e) => e.event === 'output' && e.data.chunk === 'done\n');
            assert.ok(contracts.validate('run.job-stream-event@1', out1.data).valid, JSON.stringify(out1.data));
            assert.strictEqual(out1.data.seq + 1, out2.data.seq);
            assert.strictEqual(out1.id, String(out1.data.seq));
            assert.strictEqual(out1.data.job_id, job.id);
            // Output is never streamed twice: a poll with no new chunk says nothing.
            const before = s.events.filter((e) => e.event === 'output').length;
            await t.dispatch.poll();
            await t.wait(50);
            assert.strictEqual(s.events.filter((e) => e.event === 'output').length, before);
            bot.exit(job.id, { reason: 'exited', code: 0, wallMs: 1000 });
            await t.dispatch.poll();
            const end = await s.waitFor((e) => e.event === 'end');
            assert.strictEqual(end.data.state, 'succeeded');
            assert.ok(end.data.seq > out2.data.seq);
            assert.strictEqual(await s.waitForClose(5000), true);
        });

        await check('a class the node does not advertise fails the job run.job.worker_failed', async () => {
            // The offer advertises worker:function (a stale report); the device Bot knows advertises code.
            t.setOffers([offer({ offer_id: 'off_stale' })]);
            bot.devices.set(DEVICE, { classes: ['code'] });
            const project = PROJECT();
            const job = await submit({}, { project });
            const answer = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
            assert.strictEqual(answer.state, 'failed');
            assert.strictEqual(answer.error, 'run.job.worker_failed');
            const read1 = await read(job.id, project);
            assert.strictEqual(read1.json.state, 'failed');
            assert.strictEqual(read1.json.error.code, 'run.job.worker_failed');
            assert.match(read1.json.error.detail, /bot\.class_unadvertised/);
            assert.strictEqual(read1.json.usage.wall_ms, 0);
            assert.ok(contracts.validate('run.job-read-result@1', read1.json).valid, read1.text);
            const failed = await t.outboxRows('run.job.failed', job.id);
            assert.strictEqual(failed.length, 1);
            assert.ok(contracts.validate('run.job.failed@1', failed[0].payload).valid);
            bot.devices.set(DEVICE, { classes: ['function'] });
        });

        await check('no offer for worker:<class>: the job waits queued, and expires as run.job.unplaceable at its ttl', async () => {
            t.setOffers([]);
            const project = PROJECT();
            const sentBefore = bot.callsOf('POST', '/api/v1/jobs').length;
            const job = await submit({}, { project });
            const answer = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
            assert.strictEqual(answer.state, 'queued');                                    // waits for capacity
            assert.strictEqual(bot.callsOf('POST', '/api/v1/jobs').length, sentBefore);   // nothing reached Bot
            assert.strictEqual((await read(job.id, project)).json.state, 'queued');
            // Its ttl runs out with no offer: expired, run.job.unplaceable (ADR-036 section 2).
            await t.db.exec('UPDATE run_jobs SET created_at = created_at - 100000000 WHERE id = $1', [job.id]);
            assert.strictEqual((await t.dispatch.sweep()).find((a) => a.job_id === job.id).state, 'expired');
            const read1 = await read(job.id, project);
            assert.strictEqual(read1.json.state, 'expired');
            assert.strictEqual(read1.json.error.code, 'run.job.unplaceable');
            assert.match(read1.json.error.detail, /worker:function/);
            assert.strictEqual(read1.json.placement, null);
            assert.ok(contracts.validate('run.job-read-result@1', read1.json).valid, read1.text);
            assert.ok(contracts.validate('run.job.expired@1', (await t.outboxRows('run.job.expired', job.id))[0].payload).valid);

            // An offer for another class is not a candidate either: the filter is this job's own class.
            t.setOffers([offer({ offer_id: 'off_code', capabilities: ['worker:code'] })]);
            bot.devices.set(DEVICE, { classes: ['function', 'code'] });
            const other = await submit({}, { project: PROJECT() });
            assert.strictEqual((await t.dispatch.poll()).find((a) => a.job_id === other.id).state, 'queued');
            await t.db.exec('UPDATE run_jobs SET created_at = created_at - 100000000 WHERE id = $1', [other.id]);
            await t.dispatch.sweep();                                                     // it waited; now it is out of the way

            // And the same class with an offer is placed, provider and region included.
            t.setOffers([offer({ offer_id: 'off_both', provider: 'ovh', capabilities: ['worker:function', 'worker:code'] })]);
            const ok = await submit({}, { project: PROJECT() });
            const placed = (await t.dispatch.poll()).find((a) => a.job_id === ok.id);
            assert.strictEqual(placed.state, 'placed');
            assert.strictEqual(placed.node_id, DEVICE);
            const row = await t.db.maybe('SELECT provider, region FROM run_jobs WHERE id = $1', [ok.id]);
            assert.deepStrictEqual({ provider: row.provider, region: row.region }, { provider: 'ovh', region: 'eu-west' });
            bot.devices.set(DEVICE, { classes: ['function'] });
        });

        await check('a person\'s own machine runs only that person\'s jobs, and only when the job names user-owned', async () => {
            bot.devices.set(OTHER_DEVICE, { classes: ['function'] });
            const ada = ids.newId('user');
            const bo = ids.newId('user');
            const P = PROJECT();
            t.network.members.set(`${P} ${ada}`, { role: 'owner' });
            t.network.members.set(`${P} ${bo}`, { role: 'owner' });
            t.setOffers([offer({ offer_id: 'off_user', trust: 'user-owned', owner: ada, provider: 'self', node_id: OTHER_DEVICE })]);
            const named = { requirements: { kind: 'run.function', mobility: 'job', latency_class: 'background', objective: 'balanced', trust: ['user-owned'] } };
            const asPerson = async (subject, over) => {
                const r = await t.call('POST', '/api/v1/jobs', { body: t.request(over), token: t.network.signService({ sub: 'svc:codes', cap: ['run.job.submit', 'run.job.read'] }), headers: { 'X-OV-Subject': subject, 'X-OV-Project': P } });
                assert.strictEqual(r.status, 201, r.text);
                return r.json.job;
            };
            const settle = async (job) => (await t.dispatch.poll()).find((a) => a.job_id === job.id);
            // A job that does not name user-owned never lands on anyone's machine, its owner's included.
            assert.strictEqual((await settle(await asPerson(ada, {}))).state, 'queued');
            // A job naming user-owned that is another person's, or no person's (a project's own token), waits too.
            assert.strictEqual((await settle(await asPerson(bo, named))).state, 'queued');
            assert.strictEqual((await settle(await submit(named, { project: PROJECT() }))).state, 'queued');
            // The owner's own job is placed on their machine, its owner read from Network's internal list.
            const reads = t.network.internalReads.n;
            const mine = await settle(await asPerson(ada, named));
            assert.strictEqual(mine.state, 'placed');
            assert.strictEqual(mine.node_id, OTHER_DEVICE);
            assert.ok(t.network.internalReads.n > reads, 'the owner came from the internal read');
            assert.ok(t.network.tokenRequests.scopes.includes('network.registry.read'));
            // The public list never carried it.
            const pub = await (await fetch(`${t.network.url}/api/v1/offers?kind=node`)).json();
            assert.strictEqual(pub.offers.length, 0);
            await t.db.exec(`UPDATE run_jobs SET created_at = created_at - 100000000 WHERE state = 'queued'`);
            await t.dispatch.sweep();
            bot.devices.delete(OTHER_DEVICE);
        });

        await check('a community machine runs a person\'s job only once they chose community machines; a service\'s own job never (12-13)', async () => {
            bot.devices.set(OTHER_DEVICE, { classes: ['function'] });
            const cy = ids.newId('user');
            const P = PROJECT();
            t.network.members.set(`${P} ${cy}`, { role: 'owner' });
            t.setOffers([offer({ offer_id: 'off_community', trust: 'community', provider: 'self', node_id: OTHER_DEVICE })]);
            const asCy = async () => {
                const r = await t.call('POST', '/api/v1/jobs', { body: t.request({}), token: t.network.signService({ sub: 'svc:codes', cap: ['run.job.submit', 'run.job.read'] }), headers: { 'X-OV-Subject': cy, 'X-OV-Project': P } });
                assert.strictEqual(r.status, 201, r.text);
                return r.json.job;
            };
            const settle = async (job) => (await t.dispatch.poll()).find((a) => a.job_id === job.id);
            assert.strictEqual((await settle(await asCy())).state, 'queued', 'official only by default');
            assert.strictEqual((await settle(await submit({}, { project: PROJECT() }))).state, 'queued', 'a service\'s own job: never community');
            const chose = await t.call('PUT', '/api/v1/me/placement', { token: t.network.signUser({ subject: cy }), body: { community: true } });
            assert.strictEqual(chose.status, 200, chose.text);
            const placed = await settle(await asCy());
            assert.deepStrictEqual([placed.state, placed.node_id], ['placed', OTHER_DEVICE], 'placed once they chose community machines');
        });

        await check('placement A1: the line, the learned outcome once, and a cancelled job not counted', async () => {
            const cols = await t.db.many("SELECT column_name FROM information_schema.columns WHERE table_name = 'placement_outcomes' ORDER BY column_name");
            assert.deepStrictEqual(cols.map((c) => c.column_name), ['n_w', 'ok_w', 'option_key', 'person_id', 'step_kind', 'updated_at']);
            const ada = ids.newId('user');
            const bo = ids.newId('user');
            const P = PROJECT();
            t.network.members.set(`${P} ${ada}`, { role: 'owner' });
            t.network.members.set(`${P} ${bo}`, { role: 'owner' });
            const DEV_A = `dev_${ids.ulid()}`;
            const DEV_B = `dev_${ids.ulid()}`;
            bot.devices.set(DEV_A, { classes: ['function'] });
            bot.devices.set(DEV_B, { classes: ['function'] });
            t.setOffers([
                offer({ offer_id: 'off_learn_a', trust: 'user-owned', owner: ada, provider: 'self', node_id: DEV_A }),
                offer({ offer_id: 'off_learn_b', trust: 'user-owned', owner: bo, provider: 'self', node_id: DEV_B }),
            ]);
            const named = { requirements: { kind: 'run.function', mobility: 'job', latency_class: 'background', objective: 'balanced', trust: ['user-owned'] } };
            const token = t.network.signService({ sub: 'svc:codes', cap: ['run.job.submit', 'run.job.read', 'run.job.cancel'] });
            const asPerson = async (subject, over) => {
                const r = await t.call('POST', '/api/v1/jobs', { body: t.request(over), token, headers: { 'X-OV-Subject': subject, 'X-OV-Project': P } });
                assert.strictEqual(r.status, 201, r.text);
                return r.json.job;
            };
            const settle = async (job) => (await t.dispatch.poll()).find((a) => a.job_id === job.id);

            const mine = await settle(await asPerson(ada, named));
            assert.strictEqual(mine.state, 'placed');
            const explained = await t.call('GET', `/api/v1/jobs/${mine.job_id}?explain=1`, { token, headers: { 'X-OV-Subject': ada, 'X-OV-Project': P } });
            assert.strictEqual(explained.status, 200, explained.text);
            assert.ok(explained.json.explain && typeof explained.json.explain.line === 'string' && explained.json.explain.line.length > 0, explained.text);
            assert.ok(explained.json.explain.line.includes('your machine'), explained.json.explain.line);
            assert.ok(!explained.json.explain.line.includes('off_learn_a'), 'the line never shows a raw offer id');
            assert.ok(Array.isArray(explained.json.explain.ranked));
            assert.strictEqual(explained.json.explain.others_hidden, 0);
            const storedExplain = await t.db.value('SELECT placement_explain FROM run_jobs WHERE id = $1', [mine.job_id]);
            assert.strictEqual(Number(storedExplain.others_hidden), 0);
            assert.ok(!JSON.stringify(storedExplain).includes("another person's machine"), 'the stored explain never lists another machine');
            // Another person's machine is never listed, only counted.
            const { publicExplain, displayNameOf } = require('../server/dispatch/placement');
            assert.strictEqual(displayNameOf({ offer_id: 'off_named', trust: 'user-owned', owner: ada, detail: { name: 'Ada laptop' } }, ada), 'Ada laptop');
            assert.strictEqual(displayNameOf({ offer_id: 'off_named', trust: 'third-party', provider: 'ovh' }, ada), 'ovh');
            const hidden = publicExplain({ line: 'x', ranked: [], rejected: [
                { id: 'off_other', why: "another person's machine" },
                { id: 'off_none', why: 'a user-owned machine has no owner' },
                { id: 'off_down', why: 'health down' },
            ] });
            assert.deepStrictEqual(hidden.rejected, [{ id: 'off_down', why: 'health down' }]);
            assert.strictEqual(hidden.others_hidden, 2);
            assert.ok(!JSON.stringify(hidden).includes('off_other') && !JSON.stringify(hidden).includes('off_none'));
            const { explain: _explain, ...contractBody } = explained.json;
            assert.ok(contracts.validate('run.job-read-result@1', contractBody).valid, 'the contract body is unchanged beside explain');
            bot.start(mine.job_id);
            bot.exit(mine.job_id, { reason: 'exited', code: 0, wallMs: 1000 });
            await t.dispatch.poll();
            const rows = await t.db.many('SELECT * FROM placement_outcomes WHERE person_id = $1', [ada]);
            assert.strictEqual(rows.length, 1, 'one learned row');
            assert.strictEqual(rows[0].option_key, 'off_learn_a');
            assert.strictEqual(rows[0].step_kind, 'function');
            assert.ok(Number(rows[0].ok_w) > 0 && Number(rows[0].n_w) === 1);
            await t.dispatch.poll();
            assert.strictEqual(Number((await t.db.one('SELECT n_w FROM placement_outcomes WHERE person_id = $1', [ada])).n_w), 1, 'learned once');

            const cancelled = await settle(await asPerson(bo, named));
            assert.strictEqual(cancelled.state, 'placed');
            assert.strictEqual((await t.call('POST', `/api/v1/jobs/${cancelled.job_id}/cancel`, { token, headers: { 'X-OV-Subject': bo, 'X-OV-Project': P } })).status, 200);
            await t.dispatch.poll();
            assert.strictEqual(Number(await t.db.value('SELECT count(*) FROM placement_outcomes WHERE person_id = $1', [bo])), 0, 'a cancelled job is not counted');
            bot.devices.delete(DEV_A);
            bot.devices.delete(DEV_B);
        });

        await check('a pinned machine (Codes C9c): placed only there, refused when it is offline, never moved', async () => {
            const ada = ids.newId('user');
            const bo = ids.newId('user');
            const P = PROJECT();
            const PINNED = `dev_${ids.ulid()}`;    // Bot's own id for a device (Run's placement node_id)
            const ELSEWHERE = `dev_${ids.ulid()}`;
            t.network.members.set(`${P} ${ada}`, { role: 'owner' });
            t.network.members.set(`${P} ${bo}`, { role: 'owner' });
            bot.devices.set(PINNED, { classes: ['function'] });
            const mine = offer({ offer_id: 'off_mine', trust: 'user-owned', owner: ada, provider: 'self', node_id: PINNED });
            const elsewhere = offer({ offer_id: 'off_other', node_id: ELSEWHERE });
            t.setOffers([elsewhere, mine]);
            const asAda = async (over, key = null) => t.call('POST', '/api/v1/jobs', {
                body: t.request(over), key,
                token: t.network.signService({ sub: 'svc:codes', cap: ['run.job.submit', 'run.job.read'] }),
                headers: { 'X-OV-Subject': ada, 'X-OV-Project': P },
            });

            // Ada's own machine: created, kept on the job record, and placed there — not on the first-party offer.
            const pinned = await asAda({ node: PINNED });
            assert.strictEqual(pinned.status, 201, pinned.text);
            const stored = await t.db.maybe('SELECT job FROM run_jobs WHERE id = $1', [pinned.json.job.id]);
            assert.strictEqual(stored.job.node, PINNED);
            const placed = (await t.dispatch.poll()).find((a) => a.job_id === pinned.json.job.id);
            assert.strictEqual(placed.state, 'placed');
            assert.strictEqual(placed.node_id, PINNED);
            assert.strictEqual(bot.jobs.get(pinned.json.job.id).job.node, undefined, 'node is Run\'s, never a platform.job@1 field');

            // Offline: refused now, and nothing is stored.
            const before = Number((await t.db.maybe('SELECT count(*) AS n FROM run_jobs')).n);
            t.setOffers([elsewhere]);
            const offline = await asAda({ node: PINNED });
            assert.strictEqual(offline.status, 409, offline.text);
            assert.strictEqual(offline.json.code, 'run.job.node_offline');
            assert.strictEqual(Number((await t.db.maybe('SELECT count(*) AS n FROM run_jobs')).n), before, 'a refused pin stores no job');

            // Someone else's machine is never pinnable, and a class it does not run is a plain refusal.
            t.setOffers([elsewhere, offer({ offer_id: 'off_mine', trust: 'user-owned', owner: bo, node_id: PINNED })]);
            assert.strictEqual((await asAda({ node: PINNED })).json.code, 'run.job.node_offline');
            t.setOffers([elsewhere, mine]);
            const wrongClass = await asAda({ class: 'code', artifact: { name: 'openvibe-codes', version: '1.0.0' }, node: PINNED });
            assert.strictEqual(wrongClass.status, 422, wrongClass.text);
            assert.strictEqual(wrongClass.json.code, 'run.job.worker_failed');

            // One machine, two offers, the one that runs the class listed second (12-10: ov-node-01's browser offer came
            // first, and every Codes sign-in pinned there was refused with "does not run code jobs").
            const browserFirst = { ...mine, offer_id: 'off_mine_browser', capabilities: ['worker:browser'] };
            t.setOffers([elsewhere, browserFirst, mine]);
            const twoOffers = await asAda({ node: PINNED });
            assert.strictEqual(twoOffers.status, 201, twoOffers.text);
            const placedTwo = (await t.dispatch.poll()).find((a) => a.job_id === twoOffers.json.job.id);
            assert.strictEqual(placedTwo.state, 'placed');
            assert.strictEqual(placedTwo.node_id, PINNED);
            const onlyBrowser = await asAda({ class: 'code', artifact: { name: 'openvibe-codes', version: '1.0.0' }, node: PINNED });
            assert.strictEqual(onlyBrowser.json.code, 'run.job.worker_failed', 'neither offer runs code: still refused');
            t.setOffers([elsewhere, mine]);

            // Pinned, then the machine goes down before placement: the job waits, and is never moved to the other one.
            const later = await asAda({ node: PINNED });
            assert.strictEqual(later.status, 201, later.text);
            t.setOffers([elsewhere, { ...mine, health: { status: 'down', checked_at: new Date().toISOString() } }]);
            const waiting = (await t.dispatch.poll()).find((a) => a.job_id === later.json.job.id);
            assert.strictEqual(waiting.state, 'queued', 'a pinned job never lands on another machine');

            // The pin is part of the request an idempotency key answers for.
            t.setOffers([elsewhere, mine]);
            const keyed = await asAda({ node: PINNED }, 'pin:c9c');
            assert.strictEqual(keyed.status, 201);
            assert.strictEqual((await asAda({ node: PINNED }, 'pin:c9c')).status, 200, 'the same request answers the first job');
            const changed = await asAda({}, 'pin:c9c');
            assert.strictEqual(changed.status, 409);
            assert.strictEqual(changed.json.code, 'run.idempotency.conflict');

            await t.db.exec(`UPDATE run_jobs SET created_at = created_at - 100000000 WHERE state = 'queued'`);
            await t.dispatch.sweep();
            bot.devices.delete(PINNED);
        });

        await check('a job cancelled while its frame is in flight is not placed, and Bot is told to stop it', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const job = await submit({}, { project });
            // The cancel lands after Bot took the frame and before Run recorded the placement.
            bot.mode.onDispatch = async (doc) => {
                if (doc.job.id !== job.id) return;
                bot.mode.onDispatch = null;
                const asked = await t.call('POST', `/api/v1/jobs/${job.id}/cancel`, { cap: ['run.job.cancel'], project, sub: 'svc:builder' });
                assert.strictEqual(asked.status, 200, asked.text);
                assert.strictEqual(asked.json.state, 'cancelled');              // queued: cancelled at once, never sent anywhere
            };
            const answer = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
            bot.mode.onDispatch = null;
            assert.strictEqual(answer.raced, true);
            assert.strictEqual(answer.stopped, true);
            const read1 = await read(job.id, project);
            assert.strictEqual(read1.json.state, 'cancelled');                 // an end state never changes
            assert.strictEqual(read1.json.placement, null);
            assert.strictEqual(bot.jobs.get(job.id).cancel_requested, true);   // the frame Run had sent is cancelled
            assert.strictEqual((await t.outboxRows('run.job.cancelled', job.id)).length, 1);
            assert.strictEqual((await t.outboxRows('run.job.started', job.id)).length, 0);
        });

        await check('a job cancelled while its frame is on Bot keeps its long args until Bot says the job ended (review 2)', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const sound = 'UklGR' + 'z'.repeat(6000);
            const stored = async (id) => (await t.db.one('SELECT job FROM run_jobs WHERE id = $1', [id])).job;
            const job = await submit({ args: { audio_b64: sound, lang: 'en' } }, { project });
            bot.mode.exitOnCancel = false;                                          // Bot takes the cancel; its node has not stopped yet
            try {
                bot.mode.onDispatch = async (doc) => {
                    if (doc.job.id !== job.id) return;
                    bot.mode.onDispatch = null;
                    const asked = await t.call('POST', `/api/v1/jobs/${job.id}/cancel`, { cap: ['run.job.cancel'], project, sub: 'svc:builder' });
                    assert.strictEqual(asked.json.state, 'cancelled', asked.text);
                };
                const raced = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
                bot.mode.onDispatch = null;
                assert.deepStrictEqual([raced.raced, raced.stopped], [true, true]);
                const held = await stored(job.id);
                assert.deepStrictEqual(held.sent_to, ['bot']);
                assert.deepStrictEqual([held.args.audio_b64 === sound, held.args_held, held.args_ended], [true, ['bot'], undefined], 'cancelled by Run, not yet ended on Bot');
                // Bot holds the frame and was asked to stop it, but has not said it stopped: kept, also once the grace is over.
                await t.db.exec('UPDATE run_jobs SET updated_at = updated_at - 60000 WHERE id = $1', [job.id]);
                const gets = bot.callsOf('GET', `/api/v1/jobs/${job.id}`).length;
                await t.dispatch.poll();
                assert.strictEqual(bot.callsOf('GET', `/api/v1/jobs/${job.id}`).length, gets + 1, 'Bot is asked');
                assert.strictEqual((await stored(job.id)).args.audio_b64, sound, 'Bot still holds it: the text stays');
                bot.exit(job.id, { reason: 'cancelled', code: null });
                const released = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
                assert.strictEqual(released.args_released, true);
                const gone = await stored(job.id);
                assert.deepStrictEqual(gone.args, { lang: 'en' });
                assert.deepStrictEqual(gone.args_ended, { audio_b64: { sha256: crypto.createHash('sha256').update(sound).digest('hex'), bytes: sound.length } });
                assert.strictEqual(gone.args_held, undefined);
                await t.dispatch.poll();
                assert.strictEqual(bot.callsOf('GET', `/api/v1/jobs/${job.id}`).length, gets + 2, 'never asked again');
                assert.strictEqual((await read(job.id, project)).json.state, 'cancelled');
            } finally { bot.mode.exitOnCancel = true; }
        });

        await check('a send interrupted after the fence: the cancelled job keeps its long args until Bot says it never had it (review 2)', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const sound = 'UklGR' + 'w'.repeat(6000);
            const stored = async (id) => (await t.db.one('SELECT job FROM run_jobs WHERE id = $1', [id])).job;
            const job = await submit({ args: { audio_b64: sound } }, { project });
            // A Run process fenced the job for Bot and stopped before it knew whether the frame left (a crash mid-send).
            await t.db.exec(`UPDATE run_jobs SET job = jsonb_set(job, '{sent_to}', '["bot"]') WHERE id = $1`, [job.id]);
            const asked = await t.call('POST', `/api/v1/jobs/${job.id}/cancel`, { cap: ['run.job.cancel'], project, sub: 'svc:builder' });
            assert.strictEqual(asked.json.state, 'cancelled', asked.text);
            assert.deepStrictEqual([(await stored(job.id)).args.audio_b64 === sound, (await stored(job.id)).args_held], [true, ['bot']]);
            // A send still in flight would land within the worker's timeout: Bot is not asked before then.
            const gets = bot.callsOf('GET', `/api/v1/jobs/${job.id}`).length;
            await t.dispatch.poll();
            assert.strictEqual(bot.callsOf('GET', `/api/v1/jobs/${job.id}`).length, gets);
            assert.strictEqual((await stored(job.id)).args.audio_b64, sound);
            await t.db.exec('UPDATE run_jobs SET updated_at = updated_at - 60000 WHERE id = $1', [job.id]);
            const released = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
            assert.strictEqual(released.args_released, true);                       // Bot: 404, it never had the job
            const gone = await stored(job.id);
            assert.deepStrictEqual([gone.args, Object.keys(gone.args_ended), gone.args_held], [{}, ['audio_b64'], undefined]);
            assert.strictEqual(bot.jobs.has(job.id), false);
        });

        await check('a job cancelled before any send loses its long args at once, and is never sent', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const sound = 'UklGR' + 'v'.repeat(6000);
            const job = await submit({ args: { audio_b64: sound } }, { project });
            const asked = await t.call('POST', `/api/v1/jobs/${job.id}/cancel`, { cap: ['run.job.cancel'], project, sub: 'svc:builder' });
            assert.strictEqual(asked.json.state, 'cancelled', asked.text);
            const kept = (await t.db.one('SELECT job FROM run_jobs WHERE id = $1', [job.id])).job;
            assert.deepStrictEqual([kept.args, Object.keys(kept.args_ended), kept.args_held, kept.sent_to], [{}, ['audio_b64'], undefined, []]);
            await t.dispatch.poll();
            assert.strictEqual(bot.jobs.has(job.id), false);
            assert.strictEqual(bot.callsOf('GET', `/api/v1/jobs/${job.id}`).length, 0);
        });

        await check('a ttl that ends a running job whose cancel is still pending keeps its long args until Bot says it stopped (review point 1)', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const sound = 'UklGR' + 'u'.repeat(6000);
            const stored = async (id) => (await t.db.one('SELECT job FROM run_jobs WHERE id = $1', [id])).job;
            const job = await submit({ args: { audio_b64: sound, lang: 'en' } }, { project });
            bot.mode.exitOnCancel = false;                                          // the node takes its time to stop
            try {
                await t.dispatch.poll();
                bot.start(job.id);
                await t.dispatch.poll();
                const asked = await t.call('POST', `/api/v1/jobs/${job.id}/cancel`, { cap: ['run.job.cancel'], project, sub: 'svc:builder' });
                assert.strictEqual(asked.json.state, 'running', asked.text);         // pending: Bot has not said it stopped
                await t.db.exec('UPDATE run_jobs SET created_at = created_at - 10000000 WHERE id = $1', [job.id]);
                assert.strictEqual((await t.dispatch.sweep()).find((a) => a.job_id === job.id).state, 'expired');
                const held = await stored(job.id);
                assert.deepStrictEqual([held.args.audio_b64 === sound, held.args_held, held.args_ended], [true, ['bot'], undefined], 'expired by Run while the node still runs it');
                await t.db.exec('UPDATE run_jobs SET updated_at = updated_at - 60000 WHERE id = $1', [job.id]);
                await t.dispatch.poll();
                assert.strictEqual(bot.jobs.get(job.id).state, 'running');
                assert.strictEqual((await stored(job.id)).args.audio_b64, sound, 'Bot still runs it: the text stays');
                bot.exit(job.id, { reason: 'cancelled', code: null });
                const released = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
                assert.strictEqual(released.args_released, true);
                const gone = await stored(job.id);
                assert.deepStrictEqual([gone.args, Object.keys(gone.args_ended), gone.args_held], [{ lang: 'en' }, ['audio_b64'], undefined]);
                assert.strictEqual((await read(job.id, project)).json.state, 'expired');
            } finally { bot.mode.exitOnCancel = true; }
        });

        await check('a frame the provider may hold, then a retry placed on Bot: Bot\'s end keeps the text for the provider (review point 2)', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const sound = 'UklGR' + 't'.repeat(6000);
            const stored = async (id) => (await t.db.one('SELECT job FROM run_jobs WHERE id = $1', [id])).job;
            const job = await submit({ args: { audio_b64: sound } }, { project });
            // An earlier send to the browser provider got no answer it could trust: the job stayed queued for a retry.
            await t.db.exec(`UPDATE run_jobs SET job = jsonb_set(job, '{sent_to}', '["browser-provider"]') WHERE id = $1`, [job.id]);
            assert.strictEqual((await t.dispatch.poll()).find((a) => a.job_id === job.id).state, 'placed');
            assert.deepStrictEqual((await stored(job.id)).sent_to, ['browser-provider', 'bot']);
            bot.start(job.id);
            bot.exit(job.id, { reason: 'exited', code: 0, wallMs: 1000 });
            assert.strictEqual((await t.dispatch.poll()).find((a) => a.job_id === job.id).state, 'succeeded');
            const held = await stored(job.id);
            assert.deepStrictEqual([held.args.audio_b64 === sound, held.args_held], [true, ['browser-provider']], 'Bot ended it; the provider never answered');
            await t.db.exec('UPDATE run_jobs SET updated_at = updated_at - 60000 WHERE id = $1', [job.id]);
            const gets = bot.callsOf('GET', `/api/v1/jobs/${job.id}`).length;
            await t.dispatch.poll();
            assert.strictEqual(bot.callsOf('GET', `/api/v1/jobs/${job.id}`).length, gets, 'Bot has answered: it is not asked again');
            assert.strictEqual((await stored(job.id)).args.audio_b64, sound, 'no provider here to answer: the text stays');
            assert.strictEqual((await read(job.id, project)).json.state, 'succeeded');
        });

        await check('rows whose worker keeps them running never starve the held rows behind them (review point 3)', async () => {
            t.setOffers([offer()]);
            const sound = 'UklGR' + 'k'.repeat(6000);
            const stored = async (id) => (await t.db.one('SELECT job FROM run_jobs WHERE id = $1', [id])).job;
            const was = t.config.dispatch.maxPerTick;
            bot.mode.exitOnCancel = false;
            try {
                // Older: expired by its ttl while Bot still runs it (Bot keeps answering "running").
                const stuck = await submit({ args: { audio_b64: sound } });
                await t.dispatch.poll();
                bot.start(stuck.id);
                await t.dispatch.poll();
                await t.db.exec('UPDATE run_jobs SET created_at = created_at - 10000000 WHERE id = $1', [stuck.id]);
                await t.dispatch.sweep();
                // Newer: cancelled after a send Bot never got (Bot answers 404: it can be released).
                const project = PROJECT();
                const free = await submit({ args: { audio_b64: sound } }, { project });
                await t.db.exec(`UPDATE run_jobs SET job = jsonb_set(job, '{sent_to}', '["bot"]') WHERE id = $1`, [free.id]);
                await t.call('POST', `/api/v1/jobs/${free.id}/cancel`, { cap: ['run.job.cancel'], project, sub: 'svc:builder' });
                assert.deepStrictEqual([(await stored(stuck.id)).args_held, (await stored(free.id)).args_held], [['bot'], ['bot']]);
                await t.db.exec('UPDATE run_jobs SET updated_at = 1 WHERE id = $1', [stuck.id]);
                await t.db.exec('UPDATE run_jobs SET updated_at = 2 WHERE id = $1', [free.id]);
                t.config.dispatch.maxPerTick = 1;                                   // one held row per tick
                for (let i = 0; i < 3; i++) await t.dispatch.poll();
                assert.strictEqual((await stored(free.id)).args_held, undefined, 'the newer row was reached and released');
                assert.deepStrictEqual(Object.keys((await stored(free.id)).args_ended), ['audio_b64']);
                assert.deepStrictEqual([(await stored(stuck.id)).args.audio_b64 === sound, (await stored(stuck.id)).args_held], [true, ['bot']]);
                // The walk comes back round to the older row: once Bot says it stopped, it goes too.
                bot.exit(stuck.id, { reason: 'cancelled', code: null });
                for (let i = 0; i < 6 && (await stored(stuck.id)).args_held; i++) await t.dispatch.poll();
                assert.strictEqual((await stored(stuck.id)).args_held, undefined);
            } finally {
                t.config.dispatch.maxPerTick = was;
                bot.mode.exitOnCancel = true;
            }
        });

        await check('Bot\'s cancel of a job its node has not started is provisional: the mirror keeps the long args until the node\'s job_exit (review 3: provisional cancel, active)', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const sound = 'UklGR' + 'j'.repeat(6000);
            const stored = async (id) => (await t.db.one('SELECT job FROM run_jobs WHERE id = $1', [id])).job;
            const job = await submit({ args: { audio_b64: sound, lang: 'en' } }, { project });
            Object.assign(bot.mode, { exitOnCancel: false, provisionalCancel: true });
            try {
                assert.strictEqual((await t.dispatch.poll()).find((a) => a.job_id === job.id).state, 'placed');
                const asked = await t.call('POST', `/api/v1/jobs/${job.id}/cancel`, { cap: ['run.job.cancel'], project, sub: 'svc:builder' });
                assert.ok(asked.status < 300, asked.text);
                for (let i = 0; i < 3 && (await read(job.id, project)).json.state !== 'cancelled'; i++) await t.dispatch.poll();
                // Run follows Bot's state, as before; Bot's row has no job_exit: its node has the frame and may start it.
                assert.strictEqual((await read(job.id, project)).json.state, 'cancelled');
                assert.deepStrictEqual([bot.jobs.get(job.id).state, bot.jobs.get(job.id).finished_at, bot.jobs.get(job.id).sent_at != null], ['cancelled', undefined, true]);
                const held = await stored(job.id);
                assert.deepStrictEqual([held.args.audio_b64 === sound, held.args_held, held.args_ended], [true, ['bot'], undefined], 'a provisional cancel is not the node\'s end');
                await t.db.exec('UPDATE run_jobs SET updated_at = updated_at - 60000 WHERE id = $1', [job.id]);
                const gets = bot.callsOf('GET', `/api/v1/jobs/${job.id}`).length;
                await t.dispatch.poll();
                assert.strictEqual(bot.callsOf('GET', `/api/v1/jobs/${job.id}`).length, gets + 1, 'Bot is asked');
                assert.strictEqual((await stored(job.id)).args.audio_b64, sound, 'still only Bot\'s provisional cancel: the text stays');
                bot.exit(job.id, { reason: 'cancelled', code: null });               // the node's job_exit settles it
                const released = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
                assert.strictEqual(released.args_released, true);
                const gone = await stored(job.id);
                assert.deepStrictEqual([gone.args, Object.keys(gone.args_ended), gone.args_held], [{ lang: 'en' }, ['audio_b64'], undefined]);
            } finally { Object.assign(bot.mode, { exitOnCancel: true, provisionalCancel: false }); }
        });

        await check('a held job Bot cancelled only provisionally keeps its long args until the node\'s job_exit; one Bot never sent goes (review 3: provisional cancel, held)', async () => {
            t.setOffers([offer()]);
            const sound = 'UklGR' + 'h'.repeat(6000);
            const stored = async (id) => (await t.db.one('SELECT job FROM run_jobs WHERE id = $1', [id])).job;
            const raceCancel = async (project) => {
                const job = await submit({ args: { audio_b64: sound } }, { project });
                bot.mode.onDispatch = async (doc) => {
                    if (doc.job.id !== job.id) return;
                    bot.mode.onDispatch = null;
                    const asked = await t.call('POST', `/api/v1/jobs/${job.id}/cancel`, { cap: ['run.job.cancel'], project, sub: 'svc:builder' });
                    assert.strictEqual(asked.json.state, 'cancelled', asked.text);
                };
                const raced = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
                bot.mode.onDispatch = null;
                assert.deepStrictEqual([raced.raced, raced.stopped], [true, true]);      // Run asked Bot to stop it
                await t.db.exec('UPDATE run_jobs SET updated_at = updated_at - 60000 WHERE id = $1', [job.id]);
                return job;
            };
            Object.assign(bot.mode, { exitOnCancel: false, provisionalCancel: true });
            try {
                const project = PROJECT();
                const job = await raceCancel(project);
                assert.deepStrictEqual([bot.jobs.get(job.id).state, bot.jobs.get(job.id).exit_reason, bot.jobs.get(job.id).sent_at != null], ['cancelled', undefined, true]);
                assert.deepStrictEqual((await stored(job.id)).args_held, ['bot']);
                await t.dispatch.poll();
                assert.strictEqual((await stored(job.id)).args.audio_b64, sound, 'Bot says cancelled, its node never said so: the text stays');
                assert.deepStrictEqual((await stored(job.id)).args_held, ['bot']);
                bot.exit(job.id, { reason: 'cancelled', code: null });
                assert.strictEqual((await t.dispatch.poll()).find((a) => a.job_id === job.id).args_released, true);
                assert.deepStrictEqual(Object.keys((await stored(job.id)).args_ended), ['audio_b64']);
                // The frame never left Bot (its device was away): Bot's cancel is the end, nothing else can hold it.
                bot.devices.get(DEVICE).connected = false;
                const away = await raceCancel(PROJECT());
                assert.strictEqual(bot.jobs.get(away.id).sent_at, null);
                assert.strictEqual((await t.dispatch.poll()).find((a) => a.job_id === away.id).args_released, true);
            } finally {
                delete bot.devices.get(DEVICE).connected;
                Object.assign(bot.mode, { exitOnCancel: true, provisionalCancel: false });
            }
        });

        await check('held rows arriving every tick never keep an older row from its next turn once its worker proves the end (review 3: churn)', async () => {
            t.setOffers([offer()]);
            const sound = 'UklGR' + 'g'.repeat(6000);
            const stored = async (id) => (await t.db.one('SELECT job FROM run_jobs WHERE id = $1', [id])).job;
            const grace = 2 * Math.max(Number(t.config.dispatch.timeoutMs) || 0, Number(t.config.browserProvider && t.config.browserProvider.timeoutMs) || 0);
            const was = t.config.dispatch.maxPerTick;
            // A newly ended job whose frame Bot never got (Bot answers 404 at its turn), askable from now on.
            const arrive = async () => {
                const project = PROJECT();
                const job = await submit({ args: { audio_b64: sound } }, { project });
                await t.db.exec(`UPDATE run_jobs SET job = jsonb_set(job, '{sent_to}', '["bot"]') WHERE id = $1`, [job.id]);
                await t.call('POST', `/api/v1/jobs/${job.id}/cancel`, { cap: ['run.job.cancel'], project, sub: 'svc:builder' });
                await t.db.exec('UPDATE run_jobs SET updated_at = $2 WHERE id = $1', [job.id, Date.now() - grace]);
                assert.deepStrictEqual((await stored(job.id)).args_held, ['bot']);
                return job.id;
            };
            bot.mode.exitOnCancel = false;
            try {
                // The oldest held row: expired by its ttl while Bot still runs it.
                const old = await submit({ args: { audio_b64: sound } });
                await t.dispatch.poll();
                bot.start(old.id);
                await t.dispatch.poll();
                await t.db.exec('UPDATE run_jobs SET created_at = created_at - 10000000 WHERE id = $1', [old.id]);
                await t.dispatch.sweep();
                await t.db.exec('UPDATE run_jobs SET updated_at = 1 WHERE id = $1', [old.id]);
                assert.deepStrictEqual((await stored(old.id)).args_held, ['bot']);
                t.config.dispatch.maxPerTick = 1;                                   // one held row per tick
                await arrive();
                const gets = bot.callsOf('GET', `/api/v1/jobs/${old.id}`).length;
                await t.dispatch.poll();
                assert.strictEqual(bot.callsOf('GET', `/api/v1/jobs/${old.id}`).length, gets + 1, 'the oldest row is asked first: Bot still runs it');
                bot.exit(old.id, { reason: 'cancelled', code: null });               // proven now
                let ticks = 0;
                while ((await stored(old.id)).args_held && ticks < 12) { await arrive(); await t.dispatch.poll(); ticks++; }
                assert.strictEqual((await stored(old.id)).args_held, undefined, `a new held row arrived before each of ${ticks} ticks, and the older row was still reached`);
                assert.deepStrictEqual(Object.keys((await stored(old.id)).args_ended), ['audio_b64']);
            } finally {
                t.config.dispatch.maxPerTick = was;
                bot.mode.exitOnCancel = true;
            }
        });

        await check('Bot losing a job it was sent: the job fails after a bounded number of polls', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const job = await submit({}, { project });
            await t.dispatch.poll();
            bot.forget(job.id);
            const first = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
            assert.strictEqual(first.bot_404, 1);
            assert.strictEqual((await read(job.id, project)).json.state, 'placed');   // not failed on the first miss
            const second = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
            assert.strictEqual(second.bot_404, 2);
            const third = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
            assert.strictEqual(third.state, 'failed');
            assert.strictEqual(third.error, 'run.job.worker_failed');
            const read1 = await read(job.id, project);
            assert.strictEqual(read1.json.state, 'failed');
            assert.match(read1.json.error.detail, /Bot has no job/);
            assert.strictEqual((await t.outboxRows('run.job.failed', job.id)).length, 1);
            await t.dispatch.poll();
            assert.strictEqual((await read(job.id, project)).json.state, 'failed');   // never mirrored forever
            assert.strictEqual((await t.outboxRows('run.job.failed', job.id)).length, 1);
        });

        await check('cancel of a running job reaches Bot and settles cancelled when Bot confirms', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const job = await submit({}, { project });
            await t.dispatch.poll();
            bot.start(job.id);
            await t.dispatch.poll();
            assert.strictEqual((await read(job.id, project)).json.state, 'running');
            const cancelsBefore = bot.callsOf('POST', `/api/v1/jobs/${job.id}/cancel`).length;
            const asked = await t.call('POST', `/api/v1/jobs/${job.id}/cancel`, { cap: ['run.job.cancel'], project, sub: 'svc:builder' });
            assert.strictEqual(asked.status, 200, asked.text);
            // Run does not say cancelled for work a node may still be doing: Bot was asked, and its answer decides.
            assert.strictEqual(asked.json.state, 'running');
            assert.strictEqual(bot.callsOf('POST', `/api/v1/jobs/${job.id}/cancel`).length, cancelsBefore + 1);
            const answer = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
            assert.strictEqual(answer.state, 'cancelled');
            const read1 = await read(job.id, project);
            assert.strictEqual(read1.json.state, 'cancelled');
            assert.deepStrictEqual(read1.json.exit, { reason: 'cancelled', code: null });
            assert.strictEqual(read1.json.error, null);
            assert.ok(contracts.validate('run.job-read-result@1', read1.json).valid, read1.text);
            const rows = await t.outboxRows('run.job.cancelled', job.id);
            assert.strictEqual(rows.length, 1);
            assert.strictEqual(rows[0].outbox_key, `run:${job.id}:cancelled`);
            assert.ok(contracts.validate('run.job.cancelled@1', rows[0].payload).valid);
            await t.dispatch.poll();
            assert.strictEqual(bot.callsOf('POST', `/api/v1/jobs/${job.id}/cancel`).length, cancelsBefore + 1, 'one job_cancel per job');
        });

        await check('ttl_ms running out ends the job expired, and cancels on Bot when a node holds it', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const sentBefore = bot.callsOf('POST', '/api/v1/jobs').length;
            const job = await submit({ ttl_ms: 1000 }, { project });                 // the contract's floor for ttl_ms
            await t.db.exec('UPDATE run_jobs SET created_at = created_at - 1000000 WHERE id = $1', [job.id]);
            const swept = (await t.dispatch.sweep()).find((a) => a.job_id === job.id);
            assert.strictEqual(swept.state, 'expired');
            assert.strictEqual(swept.changed, true);
            assert.strictEqual(bot.callsOf('POST', '/api/v1/jobs').length, sentBefore);   // the sweep runs before placement
            const read1 = await read(job.id, project);
            assert.strictEqual(read1.json.state, 'expired');
            assert.deepStrictEqual(read1.json.exit, { reason: 'ttl', code: null });
            assert.strictEqual(read1.json.error.code, 'run.job.ttl');
            assert.ok(contracts.validate('run.job-read-result@1', read1.json).valid, read1.text);
            const rows = await t.outboxRows('run.job.expired', job.id);
            assert.strictEqual(rows.length, 1);
            assert.strictEqual(rows[0].outbox_key, `run:${job.id}:expired`);
            assert.ok(contracts.validate('run.job.expired@1', rows[0].payload).valid);

            // A job a node holds: expired, and Bot asked to stop it.
            const held = await submit({}, { project: PROJECT() });
            await t.dispatch.poll();
            bot.start(held.id);
            await t.dispatch.poll();
            const before = bot.callsOf('POST', `/api/v1/jobs/${held.id}/cancel`).length;
            await t.db.exec('UPDATE run_jobs SET created_at = created_at - 10000000 WHERE id = $1', [held.id]);
            const second = (await t.dispatch.sweep()).find((a) => a.job_id === held.id);
            assert.strictEqual(second.state, 'expired');
            assert.strictEqual(bot.callsOf('POST', `/api/v1/jobs/${held.id}/cancel`).length, before + 1);
            const read2 = await read(held.id, await t.db.value('SELECT project_id FROM run_jobs WHERE id = $1', [held.id]));
            assert.strictEqual(read2.json.state, 'expired');
            assert.strictEqual(read2.json.error.code, 'run.job.ttl');
            assert.strictEqual(read2.json.placement.node, DEVICE);                   // the placement it had is kept
        });

        await check('the Bot token is minted once and reused, never per call', async () => {
            // Other tokens are Run's Network reads (the membership check and the people's own machines).
            const req = t.network.tokenRequests;
            const bot = req.audiences.map((aud, i) => [aud, req.scopes[i]]).filter(([aud]) => aud === 'openvibe.bot');
            assert.deepStrictEqual(bot, [['openvibe.bot', 'bot.job.dispatch']], JSON.stringify(req));
        });

        await check('the stream accepts a Bearer service token holding run.job.stream, and only that', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const job = await submit({}, { project });
            await t.dispatch.poll();
            const token = t.network.signService({ cap: ['run.job.stream'], project_id: project, sub: 'svc:watcher' });
            const s = await t.sse(`/api/v1/jobs/${job.id}/stream`, { headers: { Authorization: `Bearer ${token}` } });
            assert.strictEqual(s.status, 200, s.text);
            const state = await s.waitFor((e) => e.event === 'state');
            assert.strictEqual(state.data.job_id, job.id);
            bot.start(job.id);
            bot.stdout(job.id, 'from the token stream\n');
            await t.dispatch.poll();
            const out = await s.waitFor((e) => e.event === 'output');
            assert.strictEqual(out.data.chunk, 'from the token stream\n');
            s.close();

            const weak = t.network.signService({ cap: ['run.job.read'], project_id: project, sub: 'svc:watcher' });
            const denied = await t.sse(`/api/v1/jobs/${job.id}/stream`, { headers: { Authorization: `Bearer ${weak}` } });
            assert.strictEqual(denied.status, 403, denied.text);
            assert.strictEqual(denied.json.code, 'capability.denied');
            const stranger = t.network.signService({ cap: ['run.job.stream'], project_id: PROJECT(), sub: 'svc:watcher' });
            const hidden = await t.sse(`/api/v1/jobs/${job.id}/stream`, { headers: { Authorization: `Bearer ${stranger}` } });
            assert.strictEqual(hidden.status, 404, hidden.text);                     // another project's job: 404, never 403
            const noProject = t.network.signService({ cap: ['run.job.stream'], sub: 'svc:watcher' });
            const unowned = await t.sse(`/api/v1/jobs/${job.id}/stream`, { headers: { Authorization: `Bearer ${noProject}` } });
            assert.strictEqual(unowned.status, 403, unowned.text);
            assert.strictEqual(unowned.json.code, 'run.project_required');
            const anonymous = await t.sse(`/api/v1/jobs/${job.id}/stream`);
            assert.strictEqual(anonymous.status, 401, anonymous.text);
            assert.strictEqual(anonymous.json.code, 'ticket.required');
        });

        await check('the loop runs on its own between start() and stop()', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const job = await submit({}, { project });
            t.config.dispatch.pollMs = 50;                 // the loop's own interval (RUN_POLL_MS)
            t.dispatch.start();
            const deadline = Date.now() + 5000;
            let state = 'queued';
            while (Date.now() < deadline) {
                state = await t.db.value('SELECT state FROM run_jobs WHERE id = $1', [job.id]);
                if (state !== 'queued') break;
                await t.wait(25);
            }
            const ticks = t.dispatch.status().poller.ticks;
            t.dispatch.stop();
            assert.strictEqual(state, 'placed', `the poller placed the job by itself (saw ${state})`);
            assert.ok(ticks > 0, 'the loop ticked');
            assert.strictEqual(t.dispatch.status().poller.running, false);
        });

        await check('Bot never moves Run\'s own placement or project', async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const job = await submit({}, { project });
            // Other checks may have left waiting jobs ahead of this one in the per-tick budget: poll until it is sent.
            for (let i = 0; i < 10 && !bot.jobs.get(job.id); i++) await t.dispatch.poll();
            const row = bot.jobs.get(job.id);
            assert.ok(row, `the job reached Bot (${JSON.stringify((await read(job.id, project)).json.state)})`);
            row.node_id = OTHER_DEVICE;                     // Bot claims another node
            await t.dispatch.poll();
            const read1 = await read(job.id, project);
            assert.strictEqual(read1.json.placement.node, DEVICE);
            row.node_id = DEVICE;
            row.project_id = PROJECT();                     // and another payer
            await t.dispatch.poll();
            const read2 = await read(job.id, project);
            assert.strictEqual(read2.json.project_id, project);
            assert.strictEqual(read2.json.state, 'placed');
            row.project_id = project;
        });

        await check('no secret and no job output is ever logged by the bridge', async () => {
            const secret = t.config.oauth.clientSecret;
            assert.ok(secret);
            assert.ok(!t.logs.some((l) => l.includes(secret)), t.logs.join('\n'));
            assert.ok(!t.logs.some((l) => /from the token stream|resized 1 of 1/.test(l)), t.logs.join('\n'));
        });
    } finally {
        t.dispatch.stop();
        await t.close();
        await bot.close();
    }
    done();
}

main().catch((e) => { console.error(e); process.exit(1); });
