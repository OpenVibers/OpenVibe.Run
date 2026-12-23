'use strict';
/**
 * Big inputs that live outside the job (plan-captions-1223 step 2). A caller that used to put a piece of sound in the
 * job itself (`args.audio_b64`, ~426 KB) may instead put the bytes in the short-lived input store
 * (openvibe-sdk/job-inputs, a 2 h lifetime) and send one argument shaped `{ ref, sha256, bytes, type }`. Run keeps
 * only that in run_jobs, so the row stays small; the old field still works for one release.
 *
 * An argument is an input ref when it is an object with a string `ref` and a `sha256` key; such an argument must
 * then be exactly those four fields, valid, or the job is refused 422 (an object with only a `ref`, a git branch
 * for example, is plain JSON as before). The names of the arguments are the caller's: Run never reads the bytes.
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
 */
const { fail } = require('../util');

const KEYS = ['bytes', 'ref', 'sha256', 'type'];
const REF_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const TYPE_RE = /^[a-z0-9.+-]{1,40}\/[A-Za-z0-9.+-]{1,80}(; ?[A-Za-z0-9.+-]{1,40}=[A-Za-z0-9.+",-]{1,80})*$/;
const MAX_REFS = 32;

const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const looksLikeRef = (v) => isObject(v) && typeof v.ref === 'string' && Object.prototype.hasOwnProperty.call(v, 'sha256');

/** The input refs among a job's top-level arguments, checked → [{ name, ref, sha256, bytes, type }]; 422 when one is malformed. */
function refsOf(args) {
    if (!isObject(args)) return [];
    const out = [];
    for (const [name, v] of Object.entries(args)) {
        if (!looksLikeRef(v)) continue;
        const keys = Object.keys(v).sort();
        const bad = keys.join() !== KEYS.join() ? `it must have exactly ${KEYS.join(', ')}`
            : !REF_RE.test(v.ref) ? 'ref must match ^[A-Za-z0-9._:-]{1,200}$'
                : !SHA_RE.test(v.sha256) ? 'sha256 must be 64 lowercase hex characters'
                    : !(Number.isSafeInteger(v.bytes) && v.bytes > 0) ? 'bytes must be a whole number above 0'
                        : typeof v.type !== 'string' || !TYPE_RE.test(v.type) ? 'type must be a media type such as audio/webm' : null;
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

const goneDetail = (r) => `args.${r.name}: its bytes are no longer in the input store (they are kept 2 h); put them again and send the job with the new ref`;

module.exports = { refsOf, recordOf, firstGone, goneDetail, looksLikeRef, MAX_REFS };
