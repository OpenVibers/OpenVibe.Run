'use strict';
/**
 * Big inputs outside the job (server/jobs/input-refs.js, server/jobs/inputs-end.js; plan-captions-1223 step 2): a job
 * carries `{ ref, sha256, bytes, type }` instead of the bytes, its row stays small, a ref whose bytes are gone fails
 * clearly (and the same request can be sent again with fresh bytes), and the bytes leave the input store once the job
 * has ended. The input store is a stub with the interface Run uses: has(ref, scope), remove(ref, scope).
 *
 *   node test/job-input-refs.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

const DEVICE = 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2X';

function stubInputs() {
    const held = new Map();   // ref → scope
    const s = {
        held, calls: [], down: false, removeDown: new Set(),
        put(scope) { const ref = `ji_${crypto.randomBytes(16).toString('hex')}`; held.set(ref, scope); return ref; },
        async has(ref, scope) { s.calls.push(['has', ref, scope]); if (s.down) throw Object.assign(new Error('down'), { code: 'inputs.unavailable' }); return held.has(ref); },
        async remove(ref, scope) { s.calls.push(['remove', ref, scope]); if (s.removeDown.has(ref)) throw Object.assign(new Error('down'), { code: 'inputs.unavailable' }); held.delete(ref); },
    };
    return s;
}

const sound = crypto.randomBytes(320_000).toString('base64');   // ~426 KB, a 10 s piece of today
// Exactly what openvibe-sdk/job-inputs put() returns (OpenVibe.SDK#438, src/job-inputs.js): the four fields and the
// expiry. Each descriptor expires a second after the one before, as a put() made later would, so every repeat below
// also proves the expiry is never what a request is compared on.
let puts = 0;
const refArg = (ref) => ({ ref, sha256: crypto.createHash('sha256').update(sound).digest('hex'), bytes: 320_000, type: 'audio/webm; codecs=opus',
    expires_at: new Date(Date.UTC(2026, 11, 23, 12) + 7_200_000 + 1000 * puts++).toISOString() });

async function main() {
    const inputs = stubInputs();
    const t = await boot({ appOpts: { inputs } });
    const project = contracts.ids.newId('project');
    const as = { cap: ['run.job.submit', 'run.job.read', 'run.job.cancel'], project, sub: 'svc:live' };
    const body = (args) => ({ ...t.request(), artifact: { name: 'asr', version: '1.0.0' }, args });
    const submit = (args, key) => t.call('POST', '/api/v1/jobs', { body: body(args), ...as, key });
    const row = (id) => t.db.maybe('SELECT * FROM run_jobs WHERE id = $1', [id]);
    const rowBytes = async (id) => Number((await t.db.maybe('SELECT octet_length(row_to_json(r)::text) AS n FROM run_jobs r WHERE id = $1', [id])).n);
    const scope = { project, caller: 'service:live' };
    const store = require('../server/jobs/store');
    const { createPoller } = require('../server/jobs/poller');
    const sent = [];
    const poller = createPoller({
        config: t.config || { dispatch: { unknownPolls: 3 } }, db: t.db, store, events: t.runEvents, stream: t.stream, log: { warn: () => {}, log: () => {} },
        bot: { enabled: true, send: async ({ job }) => { sent.push(job.id); return { sent: true, created: true }; }, state: async () => null, cancel: async () => ({}) },
        placement: { choose: async () => ({ kind: 'node', node_id: DEVICE, provider: null, region: 'eu-west' }) },
        inputs,
    });

    try {
        await check('a job with a ref keeps only the ref: its row stays under 4 KB, where the bytes made it ~430 KB', async () => {
            const ref = inputs.put(scope);
            const r = await submit({ audio: refArg(ref), language: 'en' }, 'piece:1');
            assert.strictEqual(r.status, 201, r.text);
            const id = r.json.job.id;
            assert.ok(await rowBytes(id) < 4096, `the row is ${await rowBytes(id)} bytes`);
            assert.deepStrictEqual((await row(id)).input_refs, { scope, refs: [{ name: 'audio', ref }] });
            const old = await submit({ audio_b64: sound, language: 'en' }, 'piece:old');
            assert.strictEqual(old.status, 201, 'the old field still works for one release');
            assert.ok(await rowBytes(old.json.job.id) > 400_000);
            assert.strictEqual((await row(old.json.job.id)).input_refs, null);
            assert.strictEqual((await submit({ audio: refArg(ref), language: 'en' }, 'piece:1')).status, 200, 'the same request is the same job');
        });

        await check('a malformed ref is 422; an object with only a ref is plain JSON as before', async () => {
            const bad = await submit({ audio: { ...refArg(inputs.put(scope)), sha256: 'ABC' } }, 'bad:1');
            assert.strictEqual(bad.status, 422, bad.text);
            assert.strictEqual(bad.json.code, 'run.invalid_input');
            assert.match(bad.json.detail, /args\.audio is an input ref: sha256/);
            const extra = await submit({ audio: { ...refArg(inputs.put(scope)), b64: 'x' } }, 'bad:2');
            assert.strictEqual(extra.status, 422, extra.text);
            assert.strictEqual(await t.db.maybe("SELECT id FROM run_jobs WHERE idempotency_key LIKE 'bad:%'"), null);
            const git = await submit({ checkout: { ref: 'main' } }, 'git:1');
            assert.strictEqual(git.status, 201, git.text);
            assert.strictEqual((await row(git.json.job.id)).input_refs, null);
        });

        await check('a matrix whose axes are ref and sha256 is plain JSON, as it was before input refs', async () => {
            // server/checks/service.js passes a workflow's matrix as one argument; no bytes field, so no input ref.
            const r = await submit({ kind: 'check', matrix: { ref: 'v1', sha256: 'abc' } }, 'matrix:1');
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual((await row(r.json.job.id)).input_refs, null);
            assert.deepStrictEqual((await row(r.json.job.id)).job.args.matrix, { ref: 'v1', sha256: 'abc' });
            assert.strictEqual((await submit({ kind: 'check', matrix: { ref: 'v1', sha256: 'abc' } }, 'matrix:1')).status, 200);
        });

        await check('a matrix whose axes are ref, sha256 and bytes is plain JSON whatever their values: only a ji_ ref is an input', async () => {
            // A checks matrix passes numbers intact (server/checks/planner.js); { ref: 17, sha256: 'abc', bytes: 128 } was
            // taken for a malformed input ref and refused 422, so the check waited forever. No worker's isInput() opens it.
            for (const [i, matrix] of [{ ref: 17, sha256: 'abc', bytes: 128 }, { ref: 'v1', sha256: 'abc', bytes: 128, type: 'x' }, { ref: ['ji_x'], sha256: 'abc', bytes: 1 }].entries()) {
                const r = await submit({ kind: 'check', matrix }, `matrix3:${i}`);
                assert.strictEqual(r.status, 201, `${JSON.stringify(matrix)}: ${r.text}`);
                assert.strictEqual((await row(r.json.job.id)).input_refs, null);
                assert.deepStrictEqual((await row(r.json.job.id)).job.args.matrix, matrix);
                assert.strictEqual((await submit({ kind: 'check', matrix }, `matrix3:${i}`)).status, 200, 'and its repeat is the same job');
            }
        });

        await check('a ref that is not one the input store mints is plain JSON: a branch ji_release beside a valid digest is a matrix', async () => {
            // isInput() opens only ji_ and 32 lowercase hex; at a6382b46 every ji_ text made an input ref, so this matrix
            // (a checks scheduler's, which passed at 16e09721) was refused 422 and its check waited forever.
            const digest = crypto.createHash('sha256').update(sound).digest('hex');
            const near = refArg(inputs.put(scope));
            for (const [i, v] of [{ ref: 'ji_release', sha256: digest, bytes: 128, type: 'audio/webm' }, { ...near, ref: `${near.ref}0` }, { ...near, ref: near.ref.toUpperCase().replace('JI_', 'ji_') }].entries()) {
                const r = await submit({ kind: 'check', matrix: v }, `notref:${i}`);
                assert.strictEqual(r.status, 201, `${JSON.stringify(v)}: ${r.text}`);
                assert.strictEqual((await row(r.json.job.id)).input_refs, null);
                assert.deepStrictEqual((await row(r.json.job.id)).job.args.matrix, v);
                assert.strictEqual((await submit({ kind: 'check', matrix: v }, `notref:${i}`)).status, 200, 'and its repeat is the same job');
            }
        });

        await check('each field of a ref is of its own type: an array holding a valid hash is 422 and never reaches a worker', async () => {
            const cases = {
                sha256: (a) => ({ ...a, sha256: [a.sha256] }),
                type: (a) => ({ ...a, type: [a.type] }),
                expires_at: (a) => ({ ...a, expires_at: 'tomorrow' }),
            };
            for (const [field, mangle] of Object.entries(cases)) {
                const r = await submit({ audio: mangle(refArg(inputs.put(scope))) }, `typed:${field}`);
                assert.strictEqual(r.status, 422, `${field}: ${r.text}`);
                assert.strictEqual(r.json.code, 'run.invalid_input');
                assert.match(r.json.detail, new RegExp(`args\\.audio is an input ref: ${field}`));
            }
            const stamp = await submit({ audio: { ...refArg(inputs.put(scope)), expires_at: 1_766_000_000_000 } }, 'typed:stamp');
            assert.strictEqual(stamp.status, 422, stamp.text);
            assert.strictEqual(await t.db.maybe("SELECT id FROM run_jobs WHERE idempotency_key LIKE 'typed:%'"), null);
            const plain = refArg(inputs.put(scope));
            delete plain.expires_at;   // a descriptor written by hand, without the expiry, is still a ref
            const r = await submit({ audio: plain }, 'typed:plain');
            assert.strictEqual(r.status, 201, r.text);
            assert.deepStrictEqual((await row(r.json.job.id)).input_refs.refs, [{ name: 'audio', ref: plain.ref }]);
        });

        await check('a ref whose bytes are gone fails clearly, stores nothing, and the same key works again with fresh bytes', async () => {
            const r = await submit({ audio: refArg(`ji_${'0'.repeat(32)}`) }, 'retry:1');   // never put
            assert.strictEqual(r.status, 422, r.text);
            assert.strictEqual(r.json.code, 'run.input_gone');
            assert.match(r.json.detail, /args\.audio: its bytes are no longer in the input store/);
            assert.strictEqual(await t.db.maybe("SELECT id FROM run_jobs WHERE idempotency_key = 'retry:1'"), null);
            const fresh = inputs.put(scope);
            const again = await submit({ audio: refArg(fresh) }, 'retry:1');
            assert.strictEqual(again.status, 201, again.text);
            assert.ok(inputs.calls.some(([op, ref, s]) => op === 'has' && ref === fresh && s.project === project && s.caller === 'service:live'), 'checked in the caller\'s scope');
        });

        await check('an input store that cannot answer is 503 and never "there"; a repeat of a stored job is still that job', async () => {
            inputs.down = true;
            const r = await submit({ audio: refArg(inputs.put(scope)) }, 'down:1');
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(r.json.code, 'run.input.check_unavailable');
            assert.strictEqual(await t.db.maybe("SELECT id FROM run_jobs WHERE idempotency_key = 'down:1'"), null);
            const first = await t.db.maybe("SELECT id FROM run_jobs WHERE idempotency_key = 'piece:1'");
            const repeat = await submit({ audio: refArg([...inputs.held.keys()][0]), language: 'en' }, 'piece:1');
            assert.strictEqual(repeat.status, 200, `the store is not asked for a job that exists: ${repeat.text}`);
            assert.strictEqual(repeat.json.job.id, first.id);
            inputs.down = false;
        });

        await check('before the send: bytes gone since the submit fail the job run.job.input_gone and nothing is sent; a store down keeps it queued', async () => {
            const ref = inputs.put(scope);
            const id = (await submit({ audio: refArg(ref) }, 'send:1')).json.job.id;
            inputs.down = true;
            const waits = await poller.placeOne(await row(id), Date.now());
            assert.strictEqual(waits.state, 'queued');
            assert.strictEqual((await row(id)).state, 'queued');
            inputs.down = false;
            inputs.held.delete(ref);   // its 2 h ran out while it waited
            const out = await poller.placeOne(await row(id), Date.now());
            assert.strictEqual(out.state, 'failed');
            assert.deepStrictEqual(sent, [], 'never run on nothing');
            const read = await t.call('GET', `/api/v1/jobs/${id}`, as);
            assert.strictEqual(read.status, 200, read.text);
            assert.strictEqual(read.json.error.code, 'run.job.input_gone');
            assert.match(read.json.error.detail, /put them again/);
            const ok = (await submit({ audio: refArg(inputs.put(scope)) }, 'send:2')).json.job.id;
            assert.strictEqual((await poller.placeOne(await row(ok), Date.now())).state, 'placed');
            assert.deepStrictEqual(sent, [ok]);
        });

        await check('the bytes leave the store once the job has ended, by any path; a failed removal is tried again', async () => {
            const inputsEnd = require('../server/jobs/inputs-end');
            await t.db.exec("UPDATE run_jobs SET inputs_removed_ms = 0 WHERE input_refs IS NOT NULL");   // the checks above
            const at = Date.now();
            const make = async (key) => { const ref = inputs.put(scope); return { ref, id: (await submit({ audio: refArg(ref) }, key)).json.job.id }; };
            const done1 = await make('end:1');
            const cancelled = await make('end:2');
            const placed = await make('end:3');
            const stuck = await make('end:4');
            await t.db.tx((tx) => store.settle(tx, done1.id, { state: 'succeeded', exit: 'exited', code: 0, at }));
            assert.strictEqual((await t.call('POST', `/api/v1/jobs/${cancelled.id}/cancel`, as)).status, 200);
            await poller.placeOne(await row(placed.id), at);
            assert.strictEqual((await t.call('POST', `/api/v1/jobs/${placed.id}/cancel`, as)).status, 200);
            await t.db.tx((tx) => store.settle(tx, stuck.id, { state: 'failed', exit: 'failed', at }));
            inputs.removeDown.add(stuck.ref);
            const first = await inputsEnd.sweep(t.db, inputs, { now: at, batch: 1, log: { warn: () => {} } });
            assert.deepStrictEqual(first, { removed: 2, failed: 1 });
            assert.ok(!inputs.held.has(done1.ref) && !inputs.held.has(cancelled.ref));
            assert.ok(inputs.held.has(placed.ref), 'a cancel asked of a placed job: a node may still read them');
            assert.ok(inputs.held.has(stuck.ref));
            assert.strictEqual((await row(stuck.id)).inputs_removed_ms, null, 'a failed removal is never counted done');
            assert.ok(inputs.calls.some(([op, ref, s]) => op === 'remove' && ref === done1.ref && s.caller === 'service:live'));
            inputs.removeDown.clear();
            assert.deepStrictEqual(await inputsEnd.sweep(t.db, inputs, { now: at }), { removed: 1, failed: 0 });
            assert.ok(!inputs.held.has(stuck.ref));
            assert.deepStrictEqual(await inputsEnd.sweep(t.db, inputs, { now: at }), { removed: 0, failed: 0 }, 'and never twice');
        });

        await check('the same sound put again under a new ref is the same request: a lost reply retried, or two at once, is the first job, not 409', async () => {
            // Live keys a caption job by the SHA-256 of its sound (live-asr:<sha>), so an equal piece, or a retry that
            // put the bytes again, comes with the same key and a new ref; the old audio_b64 field answered it the first job.
            const key = 'live-asr:same-sound';
            const first = await submit({ audio: refArg(inputs.put(scope)), threads: 4 }, key);
            assert.strictEqual(first.status, 201, first.text);
            const again = await submit({ audio: refArg(inputs.put(scope)), threads: 4 }, key);
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(again.json.job.id, first.json.job.id);
            const both = await Promise.all([1, 2].map(() => submit({ audio: refArg(inputs.put(scope)), threads: 4 }, 'live-asr:at-once')));
            assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 201], both.map((r) => r.text).join(' | '));
            assert.strictEqual(both[0].json.job.id, both[1].json.job.id);
            const other = await submit({ audio: { ...refArg(inputs.put(scope)), bytes: 1 }, threads: 4 }, key);
            assert.strictEqual(other.status, 409, `other bytes under the same key are other work: ${other.text}`);
        });

        await check('an input ref named __proto__ is compared by its bytes like any other argument (main #539 with this rule)', async () => {
            const argsOf = (v) => JSON.parse(`{"__proto__":${JSON.stringify(v)},"w":1}`);   // JSON keeps it a plain key
            const key = 'proto-ref:1';
            const first = await submit(argsOf(refArg(inputs.put(scope))), key);
            assert.strictEqual(first.status, 201, first.text);
            const again = await submit(argsOf(refArg(inputs.put(scope))), key);
            assert.strictEqual(again.status, 200, `the same bytes under a new ref: ${again.text}`);
            assert.strictEqual(again.json.job.id, first.json.job.id);
            const other = await submit(argsOf({ ...refArg(inputs.put(scope)), bytes: 1 }), key);
            assert.strictEqual(other.status, 409, `other bytes are other work, whatever the argument is called: ${other.text}`);
        });

        await check('a job sent on bytes an ended job shares while the sweep removes them is refused, never accepted on nothing', async () => {
            // The sweep has read its page and found no live job naming the bytes; job b (the same piece under another key)
            // arrives while it removes them. b must be refused input_gone (the key stays free) or keep the bytes; on the
            // old head it was accepted 201 and then failed at the send.
            const inputsEnd = require('../server/jobs/inputs-end');
            await t.db.exec('UPDATE run_jobs SET inputs_removed_ms = 0 WHERE input_refs IS NOT NULL AND inputs_removed_ms IS NULL');
            const ref = inputs.put(scope);
            const a = (await submit({ audio: refArg(ref) }, 'race:a')).json.job.id;
            await t.db.tx((tx) => store.settle(tx, a, { state: 'succeeded', exit: 'exited', code: 0, at: Date.now() }));
            const realRemove = inputs.remove;
            const realTx = t.db.tx;
            let b = null;
            inputs.remove = async (r, s) => {
                if (r === ref && !b) {
                    // b runs until it opens its transaction (where it waits for the sweep's lock), or to its end.
                    let opened;
                    const atTx = new Promise((res) => { opened = res; });
                    t.db.tx = (...xs) => { opened(); return realTx.apply(t.db, xs); };
                    b = submit({ audio: refArg(ref) }, 'race:b');
                    await Promise.race([b, atTx]);
                    t.db.tx = realTx;
                }
                return realRemove(r, s);
            };
            try {
                assert.deepStrictEqual(await inputsEnd.sweep(t.db, inputs, { now: Date.now() }), { removed: 1, failed: 0 });
            } finally {
                inputs.remove = realRemove;
                t.db.tx = realTx;
            }
            assert.ok(b, 'job b arrived during the removal');
            const rb = await b;
            assert.ok(!inputs.held.has(ref), 'a\'s bytes are removed');
            assert.strictEqual(rb.status, 422, `accepted on bytes the sweep removed: ${rb.text}`);
            assert.strictEqual(rb.json.code, 'run.input_gone');
            assert.strictEqual(await t.db.maybe("SELECT id FROM run_jobs WHERE idempotency_key = 'race:b'"), null);
            const fresh = await submit({ audio: refArg(inputs.put(scope)) }, 'race:b');
            assert.strictEqual(fresh.status, 201, `the same key with fresh bytes: ${fresh.text}`);
        });

        await check('bytes two live jobs name stay until the last of them has ended', async () => {
            const inputsEnd = require('../server/jobs/inputs-end');
            await t.db.exec('UPDATE run_jobs SET inputs_removed_ms = 0 WHERE input_refs IS NOT NULL AND inputs_removed_ms IS NULL');
            const ref = inputs.put(scope);
            const a = (await submit({ audio: refArg(ref) }, 'shared:a')).json.job.id;   // a retry after a timeout, sent without
            const b = (await submit({ audio: refArg(ref) }, 'shared:b')).json.job.id;   // the first key, or one piece, two models
            const at = Date.now();
            await t.db.tx((tx) => store.settle(tx, a, { state: 'succeeded', exit: 'exited', code: 0, at }));
            assert.deepStrictEqual(await inputsEnd.sweep(t.db, inputs, { now: at }), { removed: 1, failed: 0 });
            assert.ok(inputs.held.has(ref), 'job b still waits for these bytes');
            sent.length = 0;
            assert.strictEqual((await poller.placeOne(await row(b), at)).state, 'placed');
            assert.deepStrictEqual(sent, [b]);
            await t.db.tx((tx) => store.settle(tx, b, { state: 'succeeded', exit: 'exited', code: 0, at }));
            assert.deepStrictEqual(await inputsEnd.sweep(t.db, inputs, { now: at }), { removed: 1, failed: 0 });
            assert.ok(!inputs.held.has(ref), 'removed once the last job naming them ended');
        });
    } finally {
        await t.close();
    }

    const bare = await boot();
    try {
        await check('without an input store a ref passes through unchecked (the store\'s own 2 h lifetime removes the bytes)', async () => {
            const r = await bare.call('POST', '/api/v1/jobs', { body: { ...bare.request(), args: { audio: refArg(`ji_${'1'.repeat(32)}`) } }, cap: ['run.job.submit'], project: contracts.ids.newId('project'), sub: 'svc:live' });
            assert.strictEqual(r.status, 201, r.text);
        });
    } finally {
        await bare.close();
    }
    done();
}

main().catch((e) => { console.error(e); process.exit(1); });
