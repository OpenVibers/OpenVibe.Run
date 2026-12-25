#!/usr/bin/env node
'use strict';
/**
 * One-off: the long text arguments of jobs created before 2026-12-22 13:00 UTC (args-end.js SINCE) leave their rows,
 * as every later job's do. The sweep in server/jobs/args-end.js never takes those rows, so the ~54 GB of stream sound
 * they hold (people's voices, ten seconds a job) would stay for good. This takes them through that same statement:
 * only ended jobs, only texts over 4096 bytes, each one's SHA-256 and size kept in args_ended so a repeat of the
 * request is still the same request, and a row at a time locked (SKIP LOCKED), so it can run beside the service and
 * beside itself.
 *
 *   node scripts/backfill-args-end.js            dry run: how many old rows are due; writes nothing
 *   node scripts/backfill-args-end.js --apply    remove them, 50 rows a statement, until none is left
 *
 * Run it with the service environment (DATABASE_URL). Every statement commits on its own: a stop or a failure keeps
 * what is done, and running it again goes on from there. It frees room inside run_jobs for new rows (after autovacuum);
 * handing that room back to the disk is a separate VACUUM FULL, which locks the table, and is the operator's choice.
 */
const argsEnd = require('../server/jobs/args-end');

const ENDED = "('succeeded', 'failed', 'cancelled', 'expired')";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The old ended rows not looked at yet (from the row's own columns: the texts are never read for it). */
async function due(db) {
    const row = await db.maybe(`SELECT count(*)::bigint AS n FROM run_jobs
        WHERE args_ended IS NULL AND state IN ${ENDED} AND created_at < $1`, [argsEnd.SINCE]);
    return Number(row.n);
}

/** → { mode, due, looked, left }: due before, rows the run looked at, due after (null on a dry run). */
async function backfill(db, { apply = false, now = Date.now(), batch = 50, pauseMs = 100, log = console } = {}) {
    const before = await due(db);
    if (!apply) return { mode: 'dry-run', due: before, looked: 0, left: null };
    let looked = 0;
    for (let n = 1; ; n++) {
        const rows = await argsEnd.sweep(db, { since: 0, before: argsEnd.SINCE, now, batch, batches: 1 });
        looked += rows;
        if (rows < batch) break;
        if (n % 100 === 0) log.error(`[Run] backfill: ${looked} of ${before} rows looked at`);
        if (pauseMs) await sleep(pauseMs);
    }
    return { mode: 'apply', due: before, looked, left: await due(db) };
}

if (require.main === module) {
    // No migrations: the schema this needs (0025, 0026) is there since the release that added the sweep.
    const { createDb } = require('openvibe-sdk/db');
    if (!process.env.DATABASE_URL) throw new Error('run with the service environment (DATABASE_URL)');
    const db = createDb({ url: process.env.DATABASE_URL, service: 'run-args-backfill', max: 1 });
    backfill(db, { apply: process.argv.includes('--apply') })
        .then((result) => {
            console.log(JSON.stringify(result));
            if (result.left) process.exitCode = 2;   // rows still due after an apply: not done, say so
        })
        .catch((e) => { console.error(`[Run] backfill failed: ${e.code || e.message}`); process.exitCode = 1; })
        .finally(() => db.close());
}

module.exports = { backfill, due };
