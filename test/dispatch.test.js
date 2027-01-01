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
            const now = Date.now();
            const busy = ['not_ready', 'shutting_down'];
            if (known) {
                const sameWork = JSON.stringify(known.job) === JSON.stringify(doc.job);
                if (!sameWork) return answer(409, { code: 'bot.job_id_reused', detail: 'this job id already names another job' });
                // Bot keeps a refused row like production: only a busy refusal asked again for a DIFFERENT node whose Link
                // did not nack it is reset to queued; same-node resend returns the same failed row, sent:false.
                if (known.state === 'failed' && busy.includes(known.fault_code) && !(known.nacked_by || []).includes(doc.node_id)) {
                    Object.assign(known, { node_id: doc.node_id, project_id: doc.project_id, subject: doc.subject, provider: doc.provider,
                        state: 'queued', fault_code: null, fault_detail: null, sent_at: null, finished_at: null, started_ms: null,
                        exit_reason: null, exit_code: null, wall_ms: null, usage_read: 0, result: null, updated_at: now });
                    known.sent_at = device.connected === false ? null : now;
                    return answer(201, { job: present(known), sent: known.sent_at != null });
                }
                if (known.node_id !== doc.node_id) return answer(409, { code: 'bot.job_id_reused', detail: 'this job is held by another device' });
                if (known.state === 'queued') { known.sent_at = known.sent_at ?? now; return answer(201, { job: present(known), sent: known.sent_at != null }); }
                return answer(201, { job: present(known), sent: false });
            }
            const row = { ...doc, id: doc.job.id, class: doc.job.class, state: 'queued', cancel_requested: false, nacked_by: [], created_at: now, updated_at: now, chunks: [] };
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
                // A killed process has no exit status: job_exit cancelled carries code null.
                if (mode.exitOnCancel && row.exit_reason == null) finish(row, { reason: 'cancelled', code: null });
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

        await check('Bot not_ready/shutting_down refusals before start requeue; a persistent same-node refusal fails promptly', async () => {
            for (const fault of ['not_ready', 'shutting_down']) {
                const project = PROJECT();
                const job = await submit({}, { project });
                await t.dispatch.poll();
                const sent = bot.callsOf('POST', '/api/v1/jobs').length;
                const raw = bot.jobs.get(job.id);
                raw.state = 'failed'; raw.fault_code = fault; raw.fault_detail = 'worker busy'; raw.started_ms = null;
                raw.exit_reason = null; raw.finished_at = Date.now(); raw.updated_at = Date.now(); raw.nacked_by = [DEVICE];
                const answer = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
                assert.strictEqual(answer.state, 'queued', fault);
                const readNow = await read(job.id, project);
                assert.strictEqual(readNow.json.state, 'queued', fault);
                assert.strictEqual(readNow.json.placement, null, fault);
                assert.strictEqual((await t.outboxRows('run.job.failed', job.id)).length, 0, fault);
                // Real Bot keeps the refused row; asking the same node again returns that failed row (sent:false)
                // instead of flapping queued/placed. Run must fail promptly with Bot's fault.
                const again = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
                assert.strictEqual(again.state, 'failed', fault + ': prompt failure instead of a placement');
                assert.ok(bot.callsOf('POST', '/api/v1/jobs').length > sent, fault + ': resent once');
                const failed = await read(job.id, project);
                assert.strictEqual(failed.json.state, 'failed', fault);
                assert.strictEqual(failed.json.error.code, 'run.job.worker_failed', fault);
                assert.match(failed.json.error.detail, new RegExp(`bot:${fault}`), fault + ': Bot fault named');
                assert.ok(contracts.validate('run.job-read-result@1', failed.json).valid, failed.text);
                assert.strictEqual((await t.outboxRows('run.job.failed', job.id)).length, 1, fault);
                await t.dispatch.poll();
                assert.strictEqual((await t.db.value('SELECT state FROM run_jobs WHERE id = $1', [job.id])), 'failed', fault + ': no flapping');
            }
            // Different node: Bot resets the busy-refused row for a node whose Link did not nack it, and the retry runs there.
            const project = PROJECT();
            const job = await submit({}, { project });
            await t.dispatch.poll();
            const raw = bot.jobs.get(job.id);
            raw.state = 'failed'; raw.fault_code = 'not_ready'; raw.fault_detail = 'worker busy'; raw.started_ms = null;
            raw.exit_reason = null; raw.finished_at = Date.now(); raw.updated_at = Date.now(); raw.nacked_by = [DEVICE];
            await t.dispatch.poll();                                              // requeue
            bot.devices.set(OTHER_DEVICE, { classes: ['function'] });
            t.setOffers([offer({ offer_id: 'off_other', node_id: OTHER_DEVICE })]);
            try {
                await t.dispatch.poll();
                const row = await t.db.maybe('SELECT state, node_id FROM run_jobs WHERE id = $1', [job.id]);
                assert.deepStrictEqual([row.state, row.node_id], ['placed', OTHER_DEVICE], 'retried on the other node');
                const nowRead = await read(job.id, project);
                assert.ok(contracts.validate('run.job-read-result@1', nowRead.json).valid, nowRead.text);
                bot.exit(job.id, { reason: 'exited', code: 0, wallMs: 10 });
                await t.dispatch.poll();
            } finally { bot.devices.delete(OTHER_DEVICE); }
        });

        await check("a placed job whose person was erased is not queued again when its node refuses it: it ends cancelled, never sent elsewhere", async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const ada = ids.newId('user');
            const job = await submit({ args: { prompt: 'what Ada asked' } }, { project });
            // Set-up: the job is Ada's own (a service submitted it for her), and Bot took it.
            await t.db.exec('UPDATE run_jobs SET requester = $2 WHERE id = $1', [job.id, `user:${ada}`]);
            await t.dispatch.poll();
            assert.strictEqual(await t.db.value('SELECT state FROM run_jobs WHERE id = $1', [job.id]), 'placed', 'set-up: placed');
            const { events, stream, outbox } = t.app.locals;
            await require('../server/account-data').create({ db: t.db, log: { log() {}, warn() {}, error() {} }, events, stream, outbox }).erase([ada]);
            assert.strictEqual(await t.db.value('SELECT requester FROM run_jobs WHERE id = $1', [job.id]), 'user:deleted', 'set-up: tombstoned, still placed');
            // The node refuses it before it starts; another node is free.
            const raw = bot.jobs.get(job.id);
            raw.state = 'failed'; raw.fault_code = 'not_ready'; raw.fault_detail = 'worker busy'; raw.started_ms = null;
            raw.exit_reason = null; raw.finished_at = Date.now(); raw.updated_at = Date.now(); raw.nacked_by = [DEVICE];
            bot.devices.set(OTHER_DEVICE, { classes: ['function'] });
            t.setOffers([offer({ offer_id: 'off_other', node_id: OTHER_DEVICE })]);
            const sends = () => bot.callsOf('POST', '/api/v1/jobs').filter((c) => c.body && c.body.job && c.body.job.id === job.id).length;
            const before = sends();
            try {
                await t.dispatch.poll();
                await t.dispatch.poll();
            } finally { bot.devices.delete(OTHER_DEVICE); t.setOffers([offer()]); }
            assert.strictEqual(sends(), before, 'never sent again, nor its prompt');
            const row = await t.db.maybe('SELECT state, node_id, usage_read, wall_ms FROM run_jobs WHERE id = $1', [job.id]);
            assert.strictEqual(row.state, 'cancelled', 'it ends cancelled: the person it was for is gone');
            assert.notStrictEqual(row.node_id, OTHER_DEVICE, 'placed on no other node');
            assert.deepStrictEqual([Number(row.usage_read), Number(row.wall_ms)], [0, 0], 'nothing billed');
            assert.strictEqual((await t.outboxRows('run.job.cancelled', job.id)).length, 1, 'its run.job.cancelled, once');
            assert.strictEqual((await t.outboxRows('run.job.queued', job.id)).length <= 1, true);
        });

        await check("a placed job whose person was erased still ends when its node finishes it: its end, its meter and its event stay on record", async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const ada = ids.newId('user');
            const job = await submit({ args: { prompt: 'what Ada asked' } }, { project });
            await t.db.exec('UPDATE run_jobs SET requester = $2 WHERE id = $1', [job.id, `user:${ada}`]);
            await t.dispatch.poll();
            const { events, stream, outbox } = t.app.locals;
            await require('../server/account-data').create({ db: t.db, log: { log() {}, warn() {}, error() {} }, events, stream, outbox }).erase([ada]);
            bot.start(job.id);
            await t.dispatch.poll();
            bot.exit(job.id, { reason: 'exited', code: 0, wallMs: 1500 });
            await t.dispatch.poll();
            const row = await t.db.maybe('SELECT state, wall_ms, requester FROM run_jobs WHERE id = $1', [job.id]);
            assert.deepStrictEqual([row.state, Number(row.wall_ms), row.requester], ['succeeded', 1500, 'user:deleted'], 'it ended, its wall clock kept');
            const rows = await t.outboxRows('run.job.succeeded', job.id);
            assert.strictEqual(rows.length, 1, 'its run.job.succeeded, once');
            assert.ok(contracts.validate('run.job.succeeded@1', rows[0].payload).valid, 'contract-valid');
            const r = await read(job.id, project);
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(contracts.validate('run.job-read-result@1', r.json).valid, r.text);
        });

        await check("a queued job tombstoned by an erasure before this release (still queued, requester user:deleted) is never sent", async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const job = await submit({ args: { prompt: 'what a gone person asked' } }, { project });
            // The release before this one tombstoned the requester and left the job queued.
            await t.db.exec("UPDATE run_jobs SET requester = 'user:deleted' WHERE id = $1", [job.id]);
            await t.dispatch.poll();
            assert.ok(!bot.jobs.has(job.id), 'it never reached Bot');
            assert.strictEqual(await t.db.value('SELECT state FROM run_jobs WHERE id = $1', [job.id]), 'cancelled');
            assert.strictEqual((await t.outboxRows('run.job.cancelled', job.id)).length, 1, 'its run.job.cancelled, once');
        });

        await check('a cross-node collision with a terminal Bot row fails cleanly instead of attaching a queued row to the old node', async () => {
            const project = PROJECT();
            const job = await submit({}, { project });
            const oldNode = OTHER_DEVICE;
            bot.devices.set(oldNode, { classes: ['function'] });
            t.setOffers([offer({ offer_id: 'off_dev', node_id: DEVICE })]);
            const now = Date.now();
            bot.jobs.set(job.id, { id: job.id, node_id: oldNode, class: 'function', state: 'failed', fault_code: 'exited_nonzero',
                fault_detail: 'old node already failed this id', project_id: project, subject: 'service:builder', cancel_requested: false,
                nacked_by: [], created_at: now, updated_at: now, finished_at: now, chunks: [] });
            try {
                await t.dispatch.poll();
                const got = await read(job.id, project);
                assert.strictEqual(got.status, 200, got.text);
                assert.strictEqual(got.json.state, 'failed');
                assert.strictEqual(got.json.placement, null, 'no placement stamped from the old node');
                assert.strictEqual(got.json.timings.placed_at, null);
                assert.ok(contracts.validate('run.job-read-result@1', got.json).valid, got.text);
            } finally { bot.devices.delete(oldNode); }
        });

        await check('adopt-succeeded-emits-terminal-receipt: a collision with a job Bot already finished settles it once, with its event', async () => {
            const project = PROJECT();
            const job = await submit({}, { project });
            const oldNode = OTHER_DEVICE;
            bot.devices.set(oldNode, { classes: ['function'] });
            t.setOffers([offer({ offer_id: 'off_dev', node_id: DEVICE })]);
            const now = Date.now();
            const result = { ok: true, thumbnail: 'ji_done' };
            bot.jobs.set(job.id, { id: job.id, node_id: oldNode, class: 'function', state: 'succeeded', fault_code: null,
                project_id: project, subject: 'service:builder', cancel_requested: false, nacked_by: [], created_at: now - 5000,
                updated_at: now, sent_at: now - 5000, started_ms: now - 4000, finished_at: now, exit_reason: 'exited', exit_code: 0,
                wall_ms: 4000, usage_read: 1, result, chunks: [{ seq: 1, chunk: 'done\n' }] });
            try {
                const answer = (await t.dispatch.poll()).find((a) => a.job_id === job.id);
                assert.strictEqual(answer.state, 'succeeded', JSON.stringify(answer));
                const got = await read(job.id, project);
                assert.strictEqual(got.status, 200, got.text);
                assert.strictEqual(got.json.state, 'succeeded');
                assert.deepStrictEqual(got.json.placement && got.json.placement.node, oldNode, 'Bot\'s placement adopted');
                assert.deepStrictEqual(got.json.exit, { reason: 'exited', code: 0 });
                assert.deepStrictEqual(got.json.result, result);
                assert.strictEqual(got.json.usage.wall_ms, 4000);
                assert.ok(got.json.timings.placed_at && got.json.timings.finished_at, got.text);
                assert.ok(contracts.validate('run.job-read-result@1', got.json).valid, got.text);
                const receipts = await t.outboxRows('run.job.succeeded', job.id);
                assert.strictEqual(receipts.length, 1, 'the terminal event is emitted through settlement');
                assert.ok(contracts.validate('run.job.succeeded@1', receipts[0].payload).valid, JSON.stringify(receipts[0].payload));
                await t.dispatch.poll();
                assert.strictEqual((await t.outboxRows('run.job.succeeded', job.id)).length, 1, 'once');
            } finally { bot.devices.delete(oldNode); }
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

        await check('a Bot output burst larger than one stream event is delivered once in full', async () => {
            const job = await submit();
            const s = await t.openStream(job.id);
            await t.dispatch.poll();
            bot.start(job.id);
            const burst = 'x'.repeat(65535) + '😀' + 'y'.repeat(134463) + 'burst-end\n';
            bot.stdout(job.id, burst);
            await t.dispatch.poll();
            await s.waitFor((e) => e.event === 'output' && e.data.chunk.endsWith('burst-end\n'));
            const output = () => s.events.filter((e) => e.event === 'output').map((e) => e.data.chunk).join('');
            assert.strictEqual(output().length, burst.length);
            assert.strictEqual(output(), burst);
            await t.dispatch.poll();
            bot.exit(job.id, { reason: 'exited', code: 0, wallMs: 1000 });
            await t.dispatch.poll();
            await s.waitFor((e) => e.event === 'end');
            assert.strictEqual(output(), burst, 'advancing the Bot ring cursor must neither lose nor repeat output');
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
            assert.strictEqual(read1.json.error.detail, 'No computer was free for this job in the time it had. Try again in a while.');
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
            assert.ok(!Object.hasOwn(explained.json, 'waiting'), 'a placed job has no waiting beside explain');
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

        await check("a queued job that ended while the poll sent the jobs before it is never sent: an erased account's job keeps its args off the node", async () => {
            t.setOffers([offer()]);
            const project = PROJECT();
            const ada = ids.newId('user');
            const first = await submit({}, { project });
            const hers = await submit({ args: { prompt: 'what Ada asked' } }, { project });
            // Set-up: the second job is Ada's own (a service submitted it for her).
            await t.db.exec('UPDATE run_jobs SET requester = $2 WHERE id = $1', [hers.id, `user:${ada}`]);
            const { events, stream, outbox } = t.app.locals;
            const erasure = require('../server/account-data').create({ db: t.db, log: { log() {}, warn() {}, error() {} }, events, stream, outbox });
            // Ada's account is erased while Bot takes the job before hers, in the same page of the poll.
            bot.mode.onDispatch = async (doc) => {
                if (doc.job.id !== first.id) return;
                bot.mode.onDispatch = null;
                await erasure.erase([ada]);
            };
            const answers = await t.dispatch.poll();
            bot.mode.onDispatch = null;
            assert.strictEqual(answers.find((a) => a.job_id === first.id).state, 'placed', 'set-up: the first job was sent');
            assert.ok(!bot.jobs.has(hers.id), 'the erased person\'s job never reached Bot');
            assert.strictEqual(bot.callsOf('POST', '/api/v1/jobs').filter((c) => c.body && c.body.job && c.body.job.id === hers.id).length, 0, 'nor their prompt');
            const row = await t.db.maybe('SELECT state, node_id FROM run_jobs WHERE id = $1', [hers.id]);
            assert.deepStrictEqual([row.state, row.node_id], ['cancelled', null], 'it stays cancelled, placed nowhere');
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

        await check('a full worker slot holds later jobs queued until a slot frees', async () => {
            await t.db.exec("UPDATE run_jobs SET state = 'succeeded' WHERE state IN ('placed', 'running')");
            t.setOffers([offer({ capacity: { workers: { function: 1 } } })]);
            const project = PROJECT();
            const reads = t.network.internalReads.n;
            const posted = bot.callsOf('POST', '/api/v1/jobs').length;
            const firstJob = await submit({}, { project });
            const secondJob = await submit({}, { project });
            const one = (await t.dispatch.poll()).find((a) => a.job_id === firstJob.id);
            assert.strictEqual(one.state, 'placed');
            assert.ok(t.network.internalReads.n > reads, 'placement reads the authorized internal offer list');
            assert.ok(t.network.tokenRequests.scopes.includes('network.registry.read'), 'the internal read is scoped');
            assert.strictEqual(bot.callsOf('POST', '/api/v1/jobs').length, posted + 1, 'only the admitted job reaches Bot');
            // Bot is the independent admission/outcome authority: start and finish through its job routes.
            bot.start(firstJob.id, Date.now());
            const running = await t.dispatch.poll();
            assert.strictEqual(running.find((a) => a.job_id === firstJob.id).state, 'running');
            assert.strictEqual(running.find((a) => a.job_id === secondJob.id).state, 'queued', 'a running job still holds its slot');
            assert.strictEqual(bot.callsOf('POST', '/api/v1/jobs').length, posted + 1, 'the held job is never sent to Bot');
            bot.exit(firstJob.id, { reason: 'exited', code: 0, wallMs: 1000 });
            const finished = await t.dispatch.poll();
            assert.strictEqual(finished.find((a) => a.job_id === firstJob.id).state, 'succeeded');
            const nextTick = await t.dispatch.poll();
            const later = nextTick.find((a) => a.job_id === secondJob.id);
            assert.strictEqual(later.state, 'placed');
            assert.strictEqual(later.node_id, DEVICE);
            assert.strictEqual(bot.callsOf('POST', '/api/v1/jobs').length, posted + 2, 'the held job is sent once a slot frees');
        });

        await check('a job already running when the offer was reported is not subtracted from free slots again', async () => {
            await t.db.exec("UPDATE run_jobs SET state = 'succeeded' WHERE state IN ('placed', 'running')");
            const project = PROJECT();
            t.setOffers([offer({ offer_id: 'off_before_report', capacity: { workers: { function: 2 } }, updated_at: new Date(Date.now() - 60_000).toISOString() })]);
            const first = await submit({}, { project });
            await t.dispatch.poll();
            const placedAt = Number(await t.db.value("SELECT (job->>'placed_at')::bigint FROM run_jobs WHERE id = $1", [first.id]));
            assert.ok(Number.isFinite(placedAt) && placedAt > 0, 'first job has a stable placed_at');
            await new Promise((r) => setTimeout(r, 20));
            const reportAt = placedAt + 5;
            // A fresh report already reflects the running job: one of its two slots is free, not zero.
            t.setOffers([offer({ offer_id: 'off_after_report', capacity: { workers: { function: 1 } }, updated_at: new Date(reportAt).toISOString() })]);
            await t.dispatch.poll();                       // mirroring bumps run_jobs.updated_at, not placed_at
            const second = await submit({}, { project });
            const polled = await t.dispatch.poll();
            const placed = polled.find((a) => a.job_id === second.id);
            assert.strictEqual(placed.state, 'placed', 'the pre-report running job does not eat the freshly reported free slot');
            assert.strictEqual(placed.node_id, DEVICE);
            const row = await t.db.maybe("SELECT state, node_id, (job->>'placed_at')::bigint AS placed_at FROM run_jobs WHERE id = $1", [second.id]);
            assert.strictEqual(row.state, 'placed');
            assert.ok(Number(row.placed_at) >= reportAt);
            await t.db.exec("UPDATE run_jobs SET state = 'succeeded' WHERE state IN ('placed', 'running')");
        });

        await check('a full pinned machine queues the next pinned job until its slot frees', async () => {
            await t.db.exec("UPDATE run_jobs SET state = 'succeeded' WHERE state IN ('placed', 'running')");
            const ada = ids.newId('user');
            const P = PROJECT();
            const PIN = `dev_${ids.ulid()}`;
            t.network.members.set(`${P} ${ada}`, { role: 'owner' });
            bot.devices.set(PIN, { classes: ['function'] });
            t.setOffers([offer({ offer_id: `off_${PIN}`, node_id: PIN, trust: 'user-owned', owner: ada, capacity: { workers: { function: 1 } } })]);
            const asAda = async (over = {}) => t.call('POST', '/api/v1/jobs', {
                body: t.request(over),
                token: t.network.signService({ sub: 'svc:codes', cap: ['run.job.submit', 'run.job.read'] }),
                headers: { 'X-OV-Subject': ada, 'X-OV-Project': P },
            });
            const posted = bot.callsOf('POST', '/api/v1/jobs').length;
            const first = await asAda({ node: PIN });
            const second = await asAda({ node: PIN });
            assert.strictEqual(first.status, 201, first.text);
            assert.strictEqual(second.status, 201, second.text);
            const firstPoll = await t.dispatch.poll();
            assert.strictEqual(firstPoll.find((a) => a.job_id === first.json.job.id).state, 'placed');
            assert.strictEqual(firstPoll.find((a) => a.job_id === second.json.job.id).state, 'queued', 'full pinned machine keeps the second pinned job queued');
            assert.strictEqual(bot.callsOf('POST', '/api/v1/jobs').length, posted + 1, 'only one pinned job reaches Bot');
            bot.start(first.json.job.id, Date.now());
            const running = await t.dispatch.poll();
            assert.strictEqual(running.find((a) => a.job_id === second.json.job.id).state, 'queued', 'the running pinned job holds the only slot');
            bot.exit(first.json.job.id, { reason: 'exited', code: 0, wallMs: 1000 });
            await t.dispatch.poll();
            const nextTick = await t.dispatch.poll();
            const placed = nextTick.find((a) => a.job_id === second.json.job.id);
            assert.strictEqual(placed.state, 'placed');
            assert.strictEqual(placed.node_id, PIN, 'still placed only on the pinned machine');
            assert.strictEqual(bot.callsOf('POST', '/api/v1/jobs').length, posted + 2, 'the waiting pinned job is sent when the slot frees');
            bot.devices.delete(PIN);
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
