'use strict';
/**
 * A job's long text arguments leave its row when the job ends (migrations/0025_job_args_end.sql, a trigger): the row keeps each
 * one's SHA-256 and size. Compare two jobs' args through this, so a repeat of an ended job is still the same job.
 */
const { createHash } = require('crypto');

const LONG_BYTES = 4096;   // the trigger's own limit

const ended = (v) => (typeof v === 'string' && Buffer.byteLength(v) > LONG_BYTES
    ? { ended: { sha256: createHash('sha256').update(v, 'utf8').digest('hex'), bytes: Buffer.byteLength(v) } } : v);
const endedArgs = (args) => (args && typeof args === 'object' && !Array.isArray(args)
    ? Object.fromEntries(Object.entries(args).map(([k, v]) => [k, ended(v)])) : args);

module.exports = { endedArgs, LONG_BYTES };
