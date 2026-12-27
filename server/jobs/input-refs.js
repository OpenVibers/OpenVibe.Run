'use strict';
/**
 * Big inputs that live outside the job (plan-captions-1223 step 2). A caller that used to put a piece of sound in the
 * job itself (`args.audio_b64`, ~426 KB) may instead put the bytes in the short-lived input store
 * (openvibe-sdk/job-inputs, a 2 h lifetime) and send one argument shaped `{ ref, sha256, bytes, type }`. Run keeps
 * only that in run_jobs, so the row stays small; the old field still works for one release.
 *
 * An argument is an input ref when it is an object whose `ref` is one the input store mints (`ji_` and 32 lowercase hex
 * characters, openvibe-sdk/job-inputs REF_RE) and that also has a `sha256` and a `bytes`: every object a worker's
 * openvibe-sdk/job-inputs isInput() could open is one (isInput() needs exactly such a ref), so none reaches a node
 * unchecked and unremoved. A ref that is not one (a branch `ji_release`, `ji_` and 33 hex) is never opened by a worker,
 * so its object is plain JSON. Such an argument must then be the descriptor put() returns, valid: `ref`, `sha256`,
 * `bytes`, `type` and optionally
 * `expires_at` (put() adds it; Run keeps it in the job but never compares or trusts it, the store answers whether the
 * bytes are there), each of its own type and no other key, or the job is refused 422. Any other object is plain JSON
 * as before, whatever it is called: a git `{ ref }`, or a checks matrix whose axes are `ref`, `sha256` and `bytes`,
 * of any values (server/checks/service.js passes the whole matrix as one argument; `{ ref: 17, sha256: 'abc',
 * bytes: 128 }` or `{ ref: 'ji_release', sha256: <64 hex>, bytes: 128, type: 'audio/webm' }` is a matrix, which no
 * worker opens as an input). The names of the arguments are the caller's: Run never reads the bytes.
 *
 * Only POST /api/v1/jobs records refs (server/api/v1.js, under lock() and the store's answer). The jobs Run makes
 * itself, a check's (server/checks/service.js, whose matrix is a repository's workflow text) and a race's sides, carry
 * no input of the store and record none: their args are plain JSON, never refused, checked or removed here.
 *
 * The input store is injected (`inputs`): `has(ref, scope)` → boolean, `remove(ref, scope)` (resolves for a ref
 * already gone). Without one, a ref is accepted and passed on unchecked, and nothing is removed here (the store's
 * own lifetime does it). With one:
 *   submit   a ref whose bytes are gone is refused 422 run.input_gone before any row is stored, so the same
 *            idempotency key may be sent again with fresh bytes; a store that cannot answer is 503, never "there"
 *   send     checked again right before the job goes to a node: gone ends the job failed run.job.input_gone
 *            (never run on nothing); a store that cannot answer keeps the job queued for the next tick
 *   end      server/jobs/inputs-end.js removes the bytes of every ended job and marks the row
 *
 * The scope is the job's project and the caller that sent it (the service, for a delegated job), fixed in the
 * row when the job is stored, so a later change to the row (an erased requester) cannot point it elsewhere.
 *
 * One job's end must never remove the bytes another job was just accepted on (the same piece sent twice, a retry under
 * a new key). The submit's check and insert and the sweep's "does a live job still name it" and removal therefore each
 * run inside a transaction holding lock() on the (scope, ref): either the new row is committed before the sweep looks
 * (and the bytes stay for it), or the removal is done before the submit asks the store (and the submit is 422).
 */
const { fail } = require('../util');

const NEEDED = ['ref', 'sha256', 'bytes'];
const FIELDS = new Set([...NEEDED, 'type', 'expires_at']);
// openvibe-sdk/job-inputs's refs (OpenVibe.SDK#438 src/job-inputs.js REF_RE): what put() mints and isInput() opens.
const REF_RE = /^ji_[0-9a-f]{32}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const TYPE_RE = /^[a-z0-9.+-]{1,40}\/[A-Za-z0-9.+-]{1,80}(; ?[A-Za-z0-9.+-]{1,40}=[A-Za-z0-9.+",-]{1,80})*$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const MAX_REFS = 32;

const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const has = (v, k) => Object.prototype.hasOwnProperty.call(v, k);
// Each value is tested for its type first: a regex coerces an array (['<64 hex>']) to its text and would pass it.
const text = (v, re) => typeof v === 'string' && re.test(v);
/** An input ref (see above): the one rule the submit, the store and the repeat compare all use. */
const looksLikeRef = (v) => isObject(v) && text(v.ref, REF_RE) && NEEDED.every((k) => has(v, k));

/** The input refs among a job's top-level arguments, checked → [{ name, ref, sha256, bytes, type }]; 422 when one is malformed. */
function refsOf(args) {
    if (!isObject(args)) return [];
    const out = [];
    for (const [name, v] of Object.entries(args)) {
        if (!looksLikeRef(v)) continue;
        const extra = Object.keys(v).filter((k) => !FIELDS.has(k));
        const bad = extra.length ? `it may have only ${[...FIELDS].join(', ')}, not ${extra.join(', ')}`
            : !text(v.sha256, SHA_RE) ? 'sha256 must be a string of 64 lowercase hex characters'
            : !(Number.isSafeInteger(v.bytes) && v.bytes > 0) ? 'bytes must be a whole number above 0'
            : !text(v.type, TYPE_RE) ? 'type must be a media type such as audio/webm'
            : has(v, 'expires_at') && !(text(v.expires_at, ISO_RE) && Number.isFinite(Date.parse(v.expires_at)))
                ? 'expires_at must be an ISO 8601 UTC time such as 2026-12-23T10:00:00.000Z' : null;
        if (bad) fail(422, 'run.invalid_input', `args.${name} is an input ref: ${bad}`);
        out.push({ name, ref: v.ref, sha256: v.sha256, bytes: v.bytes, type: v.type });
    }
    if (out.length > MAX_REFS) fail(422, 'run.invalid_input', `a job carries at most ${MAX_REFS} input refs`);
    return out;
}

/** What the row keeps: the scope and each ref's name and ref (no bytes, no hash needed to remove them); null for none. */
function recordOf(args, { projectId, requester, via = null }) {
    const refs = refsOf(args);
    if (!refs.length) return null;
    return { scope: { project: projectId, caller: via || requester }, refs: refs.map(({ name, ref }) => ({ name, ref })) };
}

/**
 * The first of a record's refs whose bytes are gone → { name, ref } | null (all there). Throws when the store could
 * not answer: the caller decides what that means, never "there".
 */
async function firstGone(inputs, record) {
    if (!inputs || !record || !Array.isArray(record.refs)) return null;
    for (const r of record.refs) {
        const there = await inputs.has(r.ref, record.scope);
        if (there === false) return r;
        if (there !== true) throw Object.assign(new Error('the input store gave no answer'), { code: 'run.input.check_unavailable' });
    }
    return null;
}

/**
 * Inside a transaction (t), wait for every ref of a record to be free of a sweep or a submit in another transaction;
 * held until t ends (pg_advisory_xact_lock, so a pooled connection never keeps it). In a fixed order, so two jobs
 * naming the same refs never wait for each other.
 */
async function lock(t, record) {
    if (!record || !Array.isArray(record.refs)) return;
    const scope = record.scope || {};
    const keys = [...new Set(record.refs.map((r) => `run.input ${JSON.stringify([scope.project ?? null, scope.caller ?? null, r.ref])}`))].sort();
    for (const k of keys) await t.maybe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [k]);
}

const goneDetail = (r) => `args.${r.name}: its bytes are no longer in the input store (they are kept 2 h); put them again and send the job with the new ref`;

module.exports = { refsOf, recordOf, firstGone, lock, goneDetail, looksLikeRef, MAX_REFS };
