'use strict';
/**
 * The bytes behind an ended job's input refs leave the input store (server/jobs/input-refs.js, plan-captions-1223).
 * Every end state counts, however it was reached (the poller's settle, the API's cancel of a queued job, Bot's answer
 * mirrored), because the sweep reads the row's state rather than hooking one of those paths. A placed or running job
 * whose cancel was asked keeps its bytes until it has ended: a node may still be reading them.
 *
 * A row is marked (inputs_removed_ms) only after every one of its refs was removed; a store that fails leaves the row
 * for the next sweep, never counted as done. The pages are walked by (updated_at, id), so rows that keep failing never
 * hold back the ones after them. Rows from before migrations/0035 have no input_refs and are never looked at.
 */
const { lock } = require('./input-refs');

const END = "('succeeded', 'failed', 'cancelled', 'expired')";
const BATCH = 100;
const EVERY_MS = 30_000;

const PAGE = `
    SELECT id, updated_at, input_refs FROM run_jobs
    WHERE input_refs IS NOT NULL AND inputs_removed_ms IS NULL AND state IN ${END}
      AND (updated_at, id) > ($1::bigint, $2::text)
    ORDER BY updated_at, id LIMIT $3`;

// The refs of a page that a job not yet ended still names in the same scope (a retry sent under a new key, one piece
// sent to two models): those bytes stay for that job, whose own end removes them.
const HELD = `
    SELECT DISTINCT input_refs->'scope' AS scope, r->>'ref' AS ref
    FROM run_jobs, jsonb_array_elements(input_refs->'refs') AS r
    WHERE input_refs IS NOT NULL AND state IN ('queued', 'placed', 'running') AND r->>'ref' = ANY($1::text[])`;

// The same, for one (scope, ref), read again under its lock right before the removal (server/jobs/input-refs.js lock()).
const HELD_ONE = `
    SELECT run_jobs.id FROM run_jobs, jsonb_array_elements(input_refs->'refs') AS r
    WHERE input_refs IS NOT NULL AND state IN ('queued', 'placed', 'running') AND r->>'ref' = $1
      AND input_refs->'scope'->>'project' IS NOT DISTINCT FROM $2 AND input_refs->'scope'->>'caller' IS NOT DISTINCT FROM $3
    LIMIT 1`;

const heldKey = (scope, ref) => `${JSON.stringify([scope && scope.project, scope && scope.caller])} ${ref}`;

/** One pass over every ended job whose bytes are still there. → { removed, failed } (rows) */
async function sweep(db, inputs, { now = Date.now(), batch = BATCH, pages = 50, log = console } = {}) {
    const out = { removed: 0, failed: 0 };
    if (!inputs) return out;
    let after = [-1, ''];
    for (let p = 0; p < pages; p++) {
        const rows = await db.many(PAGE, [after[0], after[1], batch]);
        const refs = rows.flatMap((row) => ((row.input_refs && row.input_refs.refs) || []).map((r) => r.ref));
        const held = new Set((refs.length ? await db.many(HELD, [refs]) : []).map((h) => heldKey(h.scope, h.ref)));
        for (const row of rows) {
            const record = row.input_refs || {};
            try {
                for (const r of record.refs || []) {
                    if (held.has(heldKey(record.scope, r.ref))) continue;
                    // A job accepted on these bytes since the page was read holds them too: asked again under the
                    // lock the submit takes for its check and insert, and the removal done before that lock is let go.
                    await db.tx(async (t) => {
                        await lock(t, { scope: record.scope, refs: [r] });
                        const scope = record.scope || {};
                        if (await t.maybe(HELD_ONE, [r.ref, scope.project ?? null, scope.caller ?? null])) return;
                        await inputs.remove(r.ref, record.scope);
                    });
                }
            } catch (e) {
                out.failed++;
                log.warn(`[Run] job ${row.id}: its input bytes could not be removed yet (${e.code || e.message})`);
                continue;
            }
            const marked = await db.maybe(
                `UPDATE run_jobs SET inputs_removed_ms = $2 WHERE id = $1 AND inputs_removed_ms IS NULL AND state IN ${END} RETURNING id`, [row.id, now]);
            if (marked) out.removed++;
        }
        if (rows.length < batch) break;
        const last = rows[rows.length - 1];
        after = [Number(last.updated_at), last.id];
    }
    return out;
}

/** The sweep every 30 s, never two at once; nothing without an input store. → its timer, for clearInterval */
function start(db, inputs, { log = console, everyMs = EVERY_MS } = {}) {
    if (!inputs) return null;
    let running = false;
    const timer = setInterval(async () => {
        if (running) return;
        running = true;
        try { await sweep(db, inputs, { now: Date.now(), log }); } catch (e) { log.warn(`[Run] ended jobs' input bytes: ${e.code || e.message}`); }
        running = false;
    }, everyMs);
    if (timer.unref) timer.unref();
    return timer;
}

module.exports = { sweep, start };
