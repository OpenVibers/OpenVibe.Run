'use strict';

/**
 * Truthful readiness (GET /api/ready) and the Run gauges (GET /metrics, loopback only).
 *
 *   db            required  a real round trip through the pool (db.ready(): the store that answered)
 *   valkey        optional  a real PING; without it nothing is shared between processes
 *   network_jwks  optional  the Network signing key has loaded; without it no token can be verified
 *   events        optional  OpenVibe.Events answers /api/health; without it run.job.* events wait in the outbox
 *   bot           optional  OpenVibe.Bot answers /api/health; skipped when Run cannot call it (no OV_OAUTH_CLIENT_SECRET)
 *
 * Gauges: jobs queued, placed or running, ended, waiting by class, and the outbox backlog. The durable
 * expired-unplaced count increases the counter by class. Counts only, never subjects or job payloads;
 * a scrape whose read failed leaves out its gauges. The details also carry the poller's
 * own status (server/jobs/poller.js) so a job that is not moving can be told from one that is mid-flight.
 */
const { sql } = require('openvibe-sdk/db');
const contracts = require('openvibe-contracts');
const { createReadiness, skip } = require('openvibe-shared/ready');
const { TABLE: OUTBOX } = require('./events/outbox');

const PING_TTL_MS = 15_000;
const JOB_CLASSES = contracts.schema('platform.runtime-class@1').oneOf.map((choice) => choice.const);

function probe(url, fetchImpl) {
    return async () => {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(2000), headers: { Accept: 'application/json' } });
        try { await res.body?.cancel(); } catch { /* not needed */ }
        return res.ok ? { ok: true, detail: { http_status: res.status } } : { ok: false, error: `answered HTTP ${res.status}`, detail: { http_status: res.status } };
    };
}

function createRunReadiness({ db, valkey = null, keys, config, outbox, stream = null, dispatch = null, release = null, fetchImpl = globalThis.fetch }) {
    const events = outbox.enabled
        ? probe(`${config.events.url}/api/health`, fetchImpl)
        : () => skip('events relay off (EVENTS_URL or OV_OAUTH_CLIENT_SECRET unset): run.job.* events wait in the outbox');
    const bot = dispatch && dispatch.enabled
        ? probe(`${config.dispatch.botUrl}/api/health`, fetchImpl)
        : () => skip('the dispatcher bridge to Bot is off (no OV_OAUTH_CLIENT_SECRET): no job leaves queued');
    return createReadiness({
        service: 'run',
        release,
        checks: [
            { name: 'db', required: true, check: () => db.ready() },
            { name: 'valkey', required: false, check: () => (valkey ? valkey.ready() : skip('VALKEY_URL unset: nothing is shared between processes (one process only)')) },
            { name: 'network_jwks', required: false, check: () => (keys.get() ? true : 'Network signing key not loaded yet: tokens cannot be verified') },
            { name: 'events', required: false, cacheMs: outbox.enabled ? PING_TTL_MS : 0, timeoutMs: 2500, check: events },
            { name: 'bot', required: false, cacheMs: dispatch && dispatch.enabled ? PING_TTL_MS : 0, timeoutMs: 2500, check: bot },
        ],
        details: async (body) => (body.checks.db.status === 'ok'
            ? {
                jobs_queued: await queued(db), jobs_active: await active(db), events_outbox: await outbox.status(),
                streams: stream ? stream.status().streams : null, poller: dispatch ? dispatch.status().poller : null,
            }
            : { jobs_queued: null, jobs_active: null, events_outbox: null, streams: null, poller: null }),
    });
}

async function queued(db) {
    return Number(await db.value(`SELECT count(*)::int FROM run_jobs WHERE state = 'queued'`) || 0);
}

/** Jobs on a node: placed or running (what the poller mirrors from Bot). */
async function active(db) {
    return Number(await db.value(`SELECT count(*)::int FROM run_jobs WHERE state IN ('placed', 'running')`) || 0);
}

/** Run's gauges on the openvibe-shared/metrics registry; refresh() reads them all in one query. */
function registerRunGauges(registry, { db, stream = null, now = () => Date.now(), log = console }) {
    let snap = null;
    const read = (f) => () => (snap ? f(snap) : undefined);
    registry.gauge({ name: 'run_jobs_queued', help: 'Jobs stored and waiting for a node', collect: read((s) => s.queued) });
    registry.gauge({ name: 'run_jobs_active', help: 'Jobs placed or running on a node', collect: read((s) => s.active) });
    registry.gauge({ name: 'run_jobs_ended', help: 'Jobs in an end state', collect: read((s) => s.ended) });
    registry.gauge({ name: 'run_jobs_waiting', help: 'Jobs waiting for a node by class', labelNames: ['class'],
        collect: read((s) => s.waitingByClass) });
    const expiredUnplaced = registry.counter({ name: 'run_jobs_expired_unplaced_total',
        help: 'Jobs expired without a recorded placement, by class', labelNames: ['class'] });
    registry.gauge({ name: 'run_outbox_pending', help: 'run.job.* events waiting in the outbox', collect: read((s) => s.outbox) });
    registry.gauge({ name: 'run_streams', help: 'Open job streams on this process', collect: () => (stream ? stream.status().streams : undefined) });
    return {
        async refresh() {
            try {
                const next = await Promise.race([
                    db.one(sql`WITH job_counts AS (
                        SELECT class,
                            count(*) FILTER (WHERE state = 'queued') AS queued,
                            -- A job held for its start (jobs/start-waits.js) is not waiting for a node until released.
                            count(*) FILTER (WHERE state = 'queued' AND held_by_wait IS NULL) AS waiting,
                            count(*) FILTER (WHERE state IN ('placed', 'running')) AS active,
                            count(*) FILTER (WHERE state IN ('succeeded', 'failed', 'cancelled', 'expired')) AS ended,
                            count(*) FILTER (WHERE state = 'expired' AND node_id IS NULL AND started_ms IS NULL) AS expired_unplaced
                        FROM run_jobs GROUP BY class
                    )
                    SELECT COALESCE(sum(queued), 0)::int AS queued,
                        COALESCE(sum(active), 0)::int AS active,
                        COALESCE(sum(ended), 0)::int AS ended,
                        COALESCE(jsonb_agg(jsonb_build_object('class', class, 'waiting', waiting,
                            'expired_unplaced', expired_unplaced)), '[]'::jsonb) AS by_class,
                        (SELECT count(*) FROM ${sql.ident(OUTBOX)} WHERE sent_at IS NULL AND rejected_at IS NULL)::int AS outbox
                    FROM job_counts`),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 2000).unref()),
                ]);
                const byClass = new Map(next.by_class.map((row) => [row.class, row]));
                const waitingByClass = JOB_CLASSES.map((kind) => {
                    const labels = { class: kind };
                    const row = byClass.get(kind);
                    // Ended rows are retained and their terminal state is immutable. Seed from those
                    // durable rows (including pre-release expiries), then increase only by the new
                    // total. Repeated or overlapping scrapes cannot count the same job twice.
                    const total = Number(row?.expired_unplaced || 0);
                    expiredUnplaced.inc(labels, Math.max(0, total - expiredUnplaced.get(labels)));
                    return { labels, value: Number(row?.waiting || 0) };
                });
                snap = { ...next, waitingByClass };
            } catch (e) {
                snap = null;
                log.warn(`[Run] gauges not read: ${e.message}`);
            }
        },
    };
}

module.exports = { createRunReadiness, registerRunGauges };
