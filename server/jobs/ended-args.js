'use strict';
/**
 * A job's long text arguments leave its row once the job has ended for certain (migrations/0025_job_args_end.sql): each
 * one leaves job.args, and job.args_ended keeps its SHA-256 and size under the same name. Compare two jobs' args through
 * argsOf, so a repeat of an ended job is still the same job.
 *
 * The hash is kept beside args, never in place of the value: { args, ended } are compared apart, so an argument a caller
 * sent as an object shaped like { sha256, bytes } (or any other value) is never the same request as the text it hashes.
 */
const { createHash } = require('crypto');

const LONG_BYTES = 4096;   // the migration's own limit

const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));

/**
 * The comparable args of a job record (a row's job jsonb, or a request normalized into one) → { args, ended }: `args`
 * without its long texts, `ended` the SHA-256 and size of each, from the text itself or from what the row kept of it.
 */
function argsOf(job) {
    const raw = isObject(job) ? job.args : undefined;
    const args = {};
    const ended = {};
    if (!isObject(raw)) return { args: raw ?? {}, ended };
    for (const [k, v] of Object.entries(raw)) {
        const bytes = typeof v === 'string' ? Buffer.byteLength(v, 'utf8') : 0;
        if (bytes > LONG_BYTES) ended[k] = { sha256: createHash('sha256').update(v, 'utf8').digest('hex'), bytes };
        else args[k] = v;
    }
    if (isObject(job.args_ended)) {
        for (const [k, v] of Object.entries(job.args_ended)) ended[k] = isObject(v) ? { sha256: v.sha256, bytes: Number(v.bytes) } : v;
    }
    return { args, ended };
}

module.exports = { argsOf, LONG_BYTES };
