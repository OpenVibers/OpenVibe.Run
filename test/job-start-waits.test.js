'use strict';
/**
 * Jobs that wait for their start time (plan 377, server/jobs/start-waits.js): a create naming starts_at holds the job in
 * an openvibe-sdk/events time wait on Run's own event_waits table; the wait's onEnd releases it in the same transaction,
 * and the poller places it. The deadline sweep is off by default (RUN_JOB_START_WAITS), and starts_at is refused then.
 *
 *   node test/job-start-waits.test.js
 *
 * The pinned run.job-create-request@1 is 1.0.0, which has no starts_at (it is 1.1.0 in OpenVibe.Contracts #596): Run
 * reads starts_at itself before the contract (start-waits.js contractPart). Nothing here replaces the contract's
 * validator: every request below goes through the real pinned one.
 */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const contracts = require('openvibe-contracts');
const { ids } = contracts;
const { waitsSchema } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/app');
const { testDb } = require('./helpers/db');

const DEVICE = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2X';
const HOUR = 3600_000;

async function main() {
    await check('the migration creates event_waits exactly as openvibe-sdk waitsSchema() writes it', async () => {
        const sql = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0050_job_start_waits.sql'), 'utf8');
        assert.ok(sql.includes(waitsSchema()), 'the migration carries waitsSchema() verbatim');
    });

    {
        const t = await boot();
        try {
            await check('off by default: starts_at is refused 422 and no job is stored', async () => {
                assert.strictEqual(t.config.dispatch.startWaits, false);
                const project = ids.newId('project');
                const r = await t.call('POST', '/api/v1/jobs', { body: t.request({ starts_at: new Date(Date.now() + HOUR).toISOString() }), project, cap: ['run.job.submit'], key: 'off:1' });
                assert.strictEqual(r.status, 422, r.text);
                assert.strictEqual(r.json.code, 'run.job.starts_at_off');
                assert.strictEqual(await t.db.value('SELECT count(*)::int FROM run_jobs WHERE project_id = $1', [project]), 0);
            });
            await check('off by default: the sweep ends no wait', async () => {
                const { createStartSweep } = require('../server/jobs/start-waits');
                const sweep = createStartSweep({ config: t.config, db: t.db });
                assert.strictEqual(sweep.enabled, false);
                assert.deepStrictEqual(await sweep.sweep(), []);
            });
        } finally { await t.close(); }
    }

    // The input store's bytes live at most openvibe-sdk/job-inputs TTL_SEC (2 h) from their put().
    const held = new Map();
    const inputs = {
        put() { const ref = `ji_${crypto.randomBytes(16).toString('hex')}`; held.set(ref, true); return ref; },
        async has(ref) { return held.has(ref); },
        async remove(ref) { held.delete(ref); },
    };
    const refArg = (ref) => ({ ref, sha256: 'a'.repeat(64), bytes: 1000, type: 'audio/webm' });
    const t = await boot({ env: { RUN_JOB_START_WAITS: 'on' }, appOpts: { inputs } });
    try {
        const now = () => Date.now() + t.clock.offset;
        const store = require('../server/jobs/store');
        const { createPoller } = require('../server/jobs/poller');
        const { createStartSweep } = require('../server/jobs/start-waits');
        const sent = [];
        const poller = createPoller({
            config: t.config, db: t.db, store, events: t.runEvents, stream: t.stream, now, log: { warn: () => {}, log: () => {} },
            bot: { enabled: true, send: async ({ job }) => { sent.push(job.id); return { sent: true, created: true }; }, state: async () => null, cancel: async () => ({}) },
            placement: { choose: async () => ({ kind: 'node', node_id: DEVICE, provider: null, region: 'eu-west' }) },
            startWaits: createStartSweep({ config: t.config, db: t.db, now }),
        });
        const project = ids.newId('project');
        const submit = (over, key, p = project) => t.call('POST', '/api/v1/jobs', { body: t.request(over), project: p, cap: ['run.job.submit'], key });
        const row = (id) => t.db.maybe('SELECT * FROM run_jobs WHERE id = $1', [id]);
        const wait = (id) => t.db.maybe('SELECT * FROM event_waits WHERE id = $1', [id]);
        const at = (ms) => new Date(now() + ms).toISOString();

        await check('a job with a later start stays queued and unsent; at its start the wait releases it once and it is placed', async () => {
            const r = await submit({ starts_at: at(HOUR), ttl_ms: 60_000 }, 'later:1');
            assert.strictEqual(r.status, 201, r.text);
            const id = r.json.job.id;
            const held = await row(id);
            assert.match(held.held_by_wait || '', /^wai_/);
            const w = await wait(held.held_by_wait);
            assert.strictEqual(w.kind, 'time');
            assert.strictEqual(w.ref, id);
            assert.strictEqual(w.owner, `run:${project}`);
            assert.ok(!JSON.stringify(w).includes(held.requester), 'the wait names the project and the job, never who asked (account-data exempts it)');
            assert.strictEqual(Number(w.deadline_ms), Number(held.starts_ms));
            await poller.tick();
            assert.ok(!sent.includes(id), 'not sent before its start');
            t.clock.offset += 30 * 60_000;
            await poller.tick();
            assert.strictEqual((await row(id)).state, 'queued', 'its ttl counts from its start, not its creation');
            assert.ok(!sent.includes(id));
            t.clock.offset += 30 * 60_000 + 1000;
            await poller.tick();
            assert.strictEqual(sent.filter((x) => x === id).length, 1, 'sent once at its start');
            const after = await row(id);
            assert.strictEqual(after.state, 'placed');
            assert.strictEqual(after.held_by_wait, null);
            const ended = await wait(held.held_by_wait);
            assert.strictEqual(ended.status, 'woken');
            assert.ok(ended.acked_at, 'handed on in the same transaction');
            await poller.tick();
            assert.strictEqual(sent.filter((x) => x === id).length, 1, 'never twice');
        });

        await check('a job without starts_at, or with one already past, is placed at once and holds no wait', async () => {
            const plain = await submit({}, 'plain:1');
            const past = await submit({ starts_at: at(-HOUR) }, 'past:1');
            assert.strictEqual(plain.status, 201, plain.text);
            assert.strictEqual(past.status, 201, past.text);
            for (const r of [plain, past]) assert.strictEqual((await row(r.json.job.id)).held_by_wait, null);
            await poller.tick();
            assert.ok(sent.includes(plain.json.job.id) && sent.includes(past.json.job.id));
        });

        await check('a start half a second ahead is held: never eligible before it, placed once it comes', async () => {
            const r = await submit({ starts_at: at(500) }, 'subsecond:1');
            assert.strictEqual(r.status, 201, r.text);
            const id = r.json.job.id;
            const held = await row(id);
            assert.match(held.held_by_wait || '', /^wai_/, 'held, however near its start');
            const startsMs = Number(held.starts_ms);
            t.clock.offset = startsMs - 400 - Date.now();   // 100 ms after the create, 400 ms before the start
            const eligibleBefore = (await store.waiting(t.db, 1000)).some((j) => j.id === id);
            await poller.tick();
            assert.strictEqual(eligibleBefore, false, 'not waiting for a node before its start');
            assert.ok(!sent.includes(id), 'not sent before its start');
            assert.strictEqual((await row(id)).held_by_wait, held.held_by_wait);
            t.clock.offset = startsMs - Date.now();
            await poller.tick();
            assert.strictEqual(sent.filter((x) => x === id).length, 1, 'sent once its start came');
        });

        await check('a start finer than a millisecond is read rounded up, so its wait never ends before it', async () => {
            const base = new Date(now() + HOUR).toISOString();   // …:SS.mmmZ
            const fine = base.replace('Z', '000001Z');            // one nanosecond past base
            const exact = new Date(now() + 2 * HOUR).toISOString().replace('Z', '000000Z');
            const a = await submit({ starts_at: fine }, 'fine:1');
            const b = await submit({ starts_at: exact }, 'fine:2');
            assert.strictEqual(a.status, 201, a.text);
            assert.strictEqual(b.status, 201, b.text);
            const ra = await row(a.json.job.id);
            assert.strictEqual(Number(ra.starts_ms), Date.parse(base) + 1, 'rounded up to the next millisecond');
            assert.strictEqual(Number((await wait(ra.held_by_wait)).deadline_ms), Date.parse(base) + 1);
            assert.strictEqual(Number((await row(b.json.job.id)).starts_ms), Date.parse(exact), 'whole milliseconds stay as they are');
            const again = await submit({ starts_at: fine }, 'fine:1');
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(again.json.job.id, a.json.job.id);
        });

        await check('a repeat answers the same job and makes no second wait; a different start with the same key is 409', async () => {
            const startsAt = at(2 * HOUR);
            const first = await submit({ starts_at: startsAt }, 'repeat:1');
            const again = await submit({ starts_at: startsAt }, 'repeat:1');
            assert.strictEqual(first.status, 201, first.text);
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(again.json.job.id, first.json.job.id);
            assert.strictEqual(await t.db.value('SELECT count(*)::int FROM event_waits WHERE ref = $1', [first.json.job.id]), 1);
            const moved = await submit({ starts_at: at(3 * HOUR) }, 'repeat:1');
            assert.strictEqual(moved.status, 409, moved.text);
            const dropped = await submit({}, 'repeat:1');
            assert.strictEqual(dropped.status, 409, dropped.text);
        });

        await check('a start more than 7 days ahead is 422; one not in 1.1.0\'s form is 400; neither stores anything', async () => {
            const far = await submit({ starts_at: at(8 * 24 * HOUR) }, 'far:1');
            assert.strictEqual(far.status, 422, far.text);
            assert.strictEqual(far.json.code, 'run.job.starts_too_late');
            const soon = new Date(now() + HOUR).toISOString();
            const malformed = ['tomorrow', soon.replace('T', ' '), soon.replace('Z', 'z'), soon.slice(0, 19), soon.replace(/:\d\d\./, ':60.'), 12345, null];
            for (const [i, startsAt] of malformed.entries()) {
                const bad = await submit({ starts_at: startsAt }, `bad:${i}`);
                assert.strictEqual(bad.status, 400, `${JSON.stringify(startsAt)}: ${bad.text}`);
                assert.strictEqual(bad.json.code, 'run.invalid_request');
                assert.ok(bad.text.includes('/starts_at'), bad.text);
            }
            assert.strictEqual(await t.db.value("SELECT count(*)::int FROM run_jobs WHERE idempotency_key = 'far:1' OR idempotency_key LIKE 'bad:%'"), 0);
        });

        await check('starts_at opens nothing else: another unknown field is still 400 from the released contract', async () => {
            const extra = await submit({ starts_at: at(HOUR), start_after: at(HOUR) }, 'extra:1');
            assert.strictEqual(extra.status, 400, extra.text);
            assert.strictEqual(extra.json.code, 'run.invalid_request');
            assert.strictEqual(await t.db.value("SELECT count(*)::int FROM run_jobs WHERE idempotency_key = 'extra:1'"), 0);
        });

        await check('the start is checked against the real pinned contract: offsets other than Z are held too', async () => {
            assert.strictEqual(contracts.validate('run.job-create-request@1', t.request({})).valid, true, 'the helper body is valid without starts_at');
            const local = new Date(now() + HOUR + 2 * HOUR).toISOString().slice(0, 19) + '+02:00';
            const r = await submit({ starts_at: local }, 'offset:1');
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(Number((await row(r.json.job.id)).starts_ms), Date.parse(local));
            assert.match((await row(r.json.job.id)).held_by_wait || '', /^wai_/);
        });

        await check('cancelling a held job ends its wait; its start then releases and sends nothing', async () => {
            const r = await submit({ starts_at: at(HOUR) }, 'cancel:1');
            const id = r.json.job.id;
            const waitId = (await row(id)).held_by_wait;
            const c = await t.call('POST', `/api/v1/jobs/${id}/cancel`, { project, cap: ['run.job.cancel'] });
            assert.strictEqual(c.status, 200, c.text);
            assert.strictEqual(c.json.state, 'cancelled');
            assert.strictEqual((await wait(waitId)).status, 'cancelled');
            t.clock.offset += HOUR + 1000;
            await poller.tick();
            assert.ok(!sent.includes(id));
            assert.strictEqual((await row(id)).state, 'cancelled');
        });

        await check('a cancel that lands after the start but before the sweep: the job stays cancelled and is never sent', async () => {
            const r = await submit({ starts_at: at(HOUR) }, 'late-cancel:1');
            const id = r.json.job.id;
            const waitId = (await row(id)).held_by_wait;
            t.clock.offset += HOUR + 1000;   // the start passed; no tick has swept it yet
            const c = await t.call('POST', `/api/v1/jobs/${id}/cancel`, { project, cap: ['run.job.cancel'] });
            assert.strictEqual(c.json.state, 'cancelled', c.text);
            assert.notStrictEqual((await wait(waitId)).status, 'waiting', 'the wait ended with the cancel');
            await poller.tick();
            assert.ok(!sent.includes(id));
            assert.strictEqual((await row(id)).state, 'cancelled');
        });

        await check('two sweeps at once release a due job once', async () => {
            const r = await submit({ starts_at: at(HOUR) }, 'twice:1');
            const id = r.json.job.id;
            t.clock.offset += HOUR + 1000;
            const a = createStartSweep({ config: t.config, db: t.db, now });
            const b = createStartSweep({ config: t.config, db: t.db, now });
            const [x, y] = await Promise.all([a.sweep(), b.sweep()]);
            assert.strictEqual([...x, ...y].filter((w) => w.ref === id).length, 1);
            assert.strictEqual((await row(id)).held_by_wait, null);
        });

        await check('a wait that cannot be made makes no job: past the open-wait bound the create is 429 and stores nothing', async () => {
            const busy = ids.newId('project');
            for (let i = 0; i < 20; i++) assert.strictEqual((await submit({ starts_at: at(HOUR) }, `bound:${i}`, busy)).status, 201);
            const over = await submit({ starts_at: at(HOUR) }, 'bound:20', busy);
            assert.strictEqual(over.status, 429, over.text);
            assert.strictEqual(over.json.code, 'run.job.starts_limit');
            assert.strictEqual(await t.db.value("SELECT count(*)::int FROM run_jobs WHERE project_id = $1 AND idempotency_key = 'bound:20'", [busy]), 0);
            assert.strictEqual((await submit({}, 'bound:plain', busy)).status, 201, 'a job without a start is not bounded by it');
        });
        await check('a job whose inputs are in the 2 h input store is refused any later start, even one well inside 2 h: 422, nothing stored', async () => {
            // The bytes may have been put up to 2 h before this create (here 110 minutes): the store says only whether
            // they are there, so a start one hour ahead would be released to fail run.job.input_gone.
            for (const [key, ms] of [['inputs:late', 2 * HOUR + 60_000], ['inputs:hour', HOUR], ['inputs:soon', 500]]) {
                const r = await submit({ starts_at: at(ms), args: { audio: refArg(inputs.put()) } }, key);
                assert.strictEqual(r.status, 422, `${key}: ${r.text}`);
                assert.strictEqual(r.json.code, 'run.job.starts_after_inputs');
                assert.strictEqual(await t.db.value('SELECT count(*)::int FROM run_jobs WHERE idempotency_key = $1', [key]), 0);
            }
            // A start already come is no wait: the job is taken and placed at once, as without starts_at.
            const past = await submit({ starts_at: at(-60_000), args: { audio: refArg(inputs.put()) } }, 'inputs:past');
            assert.strictEqual(past.status, 201, past.text);
            assert.strictEqual((await row(past.json.job.id)).held_by_wait, null);
            await poller.tick();
            assert.ok(sent.includes(past.json.job.id), 'sent while its bytes are there');
        });

        await check('many waits due at once: one sweep releases every job they held and marks each wait handed on', async () => {
            const ids30 = [];
            for (const p of [ids.newId('project'), ids.newId('project')]) {
                for (let i = 0; i < 15; i++) {
                    const r = await submit({ starts_at: at(HOUR) }, `many:${i}`, p);
                    assert.strictEqual(r.status, 201, r.text);
                    ids30.push(r.json.job.id);
                }
            }
            const waitIds = await Promise.all(ids30.map(async (id) => (await row(id)).held_by_wait));
            t.clock.offset += HOUR + 1000;
            await createStartSweep({ config: t.config, db: t.db, now }).sweep();
            for (const id of ids30) assert.strictEqual((await row(id)).held_by_wait, null, `job ${id} released`);
            for (const w of waitIds) {
                const ended = await wait(w);
                assert.strictEqual(ended.status, 'woken');
                assert.ok(ended.acked_at, `wait ${w} handed on`);
            }
        });

        await check('a job held while the switch was on is still released at its start after the switch is turned off', async () => {
            const r = await submit({ starts_at: at(HOUR) }, 'switch-off:1');
            assert.strictEqual(r.status, 201, r.text);
            const id = r.json.job.id;
            // The restart with RUN_JOB_START_WAITS=off: a new poller whose sweep is made from the off config.
            const off = { ...t.config, dispatch: { ...t.config.dispatch, startWaits: false } };
            const restarted = createPoller({
                config: off, db: t.db, store, events: t.runEvents, stream: t.stream, now, log: { warn: () => {}, log: () => {} },
                bot: { enabled: true, send: async ({ job }) => { sent.push(job.id); return { sent: true, created: true }; }, state: async () => null, cancel: async () => ({}) },
                placement: { choose: async () => ({ kind: 'node', node_id: DEVICE, provider: null, region: 'eu-west' }) },
                startWaits: createStartSweep({ config: off, db: t.db, now }),
            });
            t.clock.offset += HOUR + 1000;
            await restarted.tick();
            assert.strictEqual(sent.filter((x) => x === id).length, 1, 'sent at its start, not stranded until its ttl');
            assert.strictEqual((await row(id)).state, 'placed');
        });
    } finally { await t.close(); }

    // Drain before an update (server/drain.js, from main): a job held for its start is new work like any other. The
    // refusal comes after mint() made its wait, so the wait must roll back with the row, and a repeat of a job already
    // admitted still answers that job.
    {
        const os = require('os');
        const flag = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'run-drain-waits-')), 'drain');
        const d = await boot({ env: { RUN_JOB_START_WAITS: 'on', RUN_DRAIN_FILE: flag } });
        try {
            await check('while Run drains, a job with a later start is 503 run.draining and leaves neither a job nor a wait', async () => {
                const project = ids.newId('project');
                const body = d.request({ starts_at: new Date(Date.now() + HOUR).toISOString() });
                const first = await d.call('POST', '/api/v1/jobs', { body, project, cap: ['run.job.submit'], key: 'drain:1' });
                assert.strictEqual(first.status, 201, first.text);
                fs.writeFileSync(flag, '');
                const refused = await d.call('POST', '/api/v1/jobs', { body: d.request({ starts_at: new Date(Date.now() + HOUR).toISOString() }), project, cap: ['run.job.submit'], key: 'drain:2' });
                assert.strictEqual(refused.status, 503, refused.text);
                assert.strictEqual(refused.json.code, 'run.draining');
                assert.strictEqual(await d.db.value('SELECT count(*)::int FROM run_jobs WHERE project_id = $1', [project]), 1, 'the refused job rolled back');
                assert.strictEqual(await d.db.value('SELECT count(*)::int FROM event_waits WHERE owner = $1', [`run:${project}`]), 1, 'its wait rolled back with it');
                const repeat = await d.call('POST', '/api/v1/jobs', { body, project, cap: ['run.job.submit'], key: 'drain:1' });
                assert.strictEqual(repeat.status, 200, repeat.text);
                assert.strictEqual(repeat.json.job.id, first.json.job.id);
                assert.strictEqual(await d.db.value('SELECT count(*)::int FROM event_waits WHERE owner = $1', [`run:${project}`]), 1, 'the repeat made no second wait');
            });
        } finally { fs.rmSync(flag, { force: true }); await d.close(); }
    }

    await check('a job held for its start rents no compute machine; the same job released does', async () => {
        const { createBroker } = require('../server/compute/broker');
        const { createPlacementChoices } = require('../server/placement-choices');
        const bought = [];
        for (const held of [true, false]) {
            const db = await testDb();
            try {
                const at = Date.now();
                const config = { compute: { enabled: true, dry_run: false, owner: 'user:' + ids.newId('user'), job_pool: 'p', inventory: {},
                    pools: { p: { kind: 'browser', strategy: 'cheapest', currency: 'USD', providers: ['hetzner'], min_warm: 0, max_machines: 2 } },
                    providers: { hetzner: { key: 'stub', monthly_cap: '10', currency: 'USD', image: 'prepared', costs_bounded: true, extra_hourly: '0' } } } };
                const adapters = { hetzner: {
                    quote: async () => [{ provider: 'hetzner', id: 'cx', hourly: 0.1, gpu_mb: 0, ram_mb: 8192, currency: 'USD', region: 'eu', tier: 'dedicated', setup: 0, billing_seconds: 3600, expires_at: at + 60000 }],
                    provision: async () => { bought.push(held); return { id: 'remote-1' }; },
                    health: async () => ({ state: 'running' }), release: async () => {},
                } };
                await db.db.query(`INSERT INTO run_jobs (id, project_id, requester, idempotency_key, class, job, ttl_ms, state, created_at, updated_at, held_by_wait, starts_ms)
                    VALUES ($1, 'proj_1', $2, 'k', 'browser', $3, 3600000, 'queued', $4, $4, $5, $6)`,
                [ids.newId('job'), 'user:' + ids.newId('user'), JSON.stringify({ requirements: { kind: 'run.browser', mobility: 'job', latency_class: 'background', objective: 'balanced' } }),
                    at - 60000, held ? 'wai_01J8Z4M2Q0R7T9YV3K6N8P1W2X' : null, held ? at + HOUR : null]);
                await createBroker({ db: db.db, config, adapters, desks: { enabled: true, hosts: async () => [] }, ownedOffers: async () => [],
                    choices: createPlacementChoices({ db: db.db, now: () => at }), now: () => at, log: { warn() {} } }).tick();
            } finally { await db.close(); }
        }
        assert.deepStrictEqual(bought, [false], 'only the released job rents');
    });

    {
        const m = await boot();
        try {
            await check('a job held for its start is queued but not waiting for a node in /metrics; released, it is waiting', async () => {
                const metric = (text, name, labels = '') => {
                    const line = text.split('\n').find((s) => s.startsWith(`${name}${labels} `));
                    return line ? Number(line.split(' ').at(-1)) : undefined;
                };
                const at = Date.now();
                const id = ids.newId('job');
                await m.db.query(`INSERT INTO run_jobs (id, project_id, requester, idempotency_key, class, job, ttl_ms, state, created_at, updated_at, held_by_wait, starts_ms)
                    VALUES ($1, 'proj_1', 'svc:builder', 'held:1', 'linux', '{}', 3600000, 'queued', $2, $2, 'wai_01J8Z4M2Q0R7T9YV3K6N8P1W2X', $3)`, [id, at, at + HOUR]);
                let r = await m.call('GET', '/metrics', { token: null });
                assert.strictEqual(r.status, 200, r.text);
                assert.strictEqual(metric(r.text, 'run_jobs_queued'), 1, 'still a stored queued job');
                assert.strictEqual(metric(r.text, 'run_jobs_waiting', '{class="linux"}'), 0, 'not waiting for a node while held');
                await m.db.query('UPDATE run_jobs SET held_by_wait = NULL WHERE id = $1', [id]);
                r = await m.call('GET', '/metrics', { token: null });
                assert.strictEqual(metric(r.text, 'run_jobs_queued'), 1);
                assert.strictEqual(metric(r.text, 'run_jobs_waiting', '{class="linux"}'), 1, 'released, it waits for a node');
            });
        } finally { await m.close(); }
    }

    done();
}

main().catch((e) => { console.error(e); process.exit(1); });
