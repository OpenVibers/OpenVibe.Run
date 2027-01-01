'use strict';

/**
 * Placement — which node runs a job (plan T14 step 7, R3): Run states the job's
 * platform.workload-requirements@1 and reads Fabric offers; openvibe-sdk/placement's plan() does the
 * choosing (ADR-036: "Run writes no placer of its own. A service states requirements and reads results; it
 * does not rank offers.").
 *
 *   choose(row) → { node_id, provider, region, offer_id, trust, reasons } | null
 *
 * The candidate offers come from OpenVibe.Network's public resource registry
 * (GET {OV_NETWORK_URL}/api/v1/offers?kind=node), where a paired Link's runtime classes are published as
 * platform.resource-offer@1 with the reserved `worker:<class>` capability (ADR-036 §3: "device node_id →
 * resource-offer.node_id"), so an offer's node_id is the device Bot dispatches to. The public projection
 * leaves `capacity` out (Network redacts it), so the `worker:<class>` free-slot check inside plan() cannot
 * fire here; Run holds no network.resource.report grant and must not invent one — see For Opus in the PR.
 *
 * The trust policy is the job's own: plan() filters on requirements.trust, kind, latency_class, objective,
 * residency and resources, and Run only adds the job's `worker:<class>` capability (a candidate must
 * advertise the class the job runs). One rule Run applies before the placer sees anything, because the
 * released contract states it and the SDK's current default does not: **user-owned is never a default**
 * (platform.workload-requirements@1: "when absent, first-party, partner, community and external"). plan()
 * falls back to its TRUST_ORDER, which lists user-owned, so a job that names no trust would otherwise be
 * placed on a stranger's personal Node; Run drops user-owned offers unless the requirements name
 * user-owned (see For Opus: the SDK's TRUST_ORDER and the contract disagree).
 *
 * External providers (plan T14 R4a): when an adapter is on (server/dispatch/browser-provider.js), the offers of
 * kind=provider (GET …/api/v1/offers?kind=provider) whose `provider` names it and that advertise worker:<class>
 * for a class the adapter runs are candidates beside the nodes, and plan() chooses among both. Such an offer has
 * no device, so the placement's node is its node_id when it names one and its offer_id otherwise; the chosen
 * `provider` is what the poller routes on (the job row stores it). A node offer cannot borrow that name: a kind
 * node offer naming an external provider is dropped, so a job Bot carries is never mirrored from a provider.
 * The provider's API key is Run's own environment's and never an offer's (platform.resource-offer@1 has no field
 * for one).
 *
 * Every offer is validated against platform.resource-offer@1 before it reaches plan(); the offers answer is
 * cached for RUN_OFFERS_TTL_MS, so one tick places many jobs off one read. A Network that does not answer
 * throws PlacementError(retryable) — the poller tries again next tick and never fails a job for it. An
 * answer with no eligible candidate is null, which the poller settles run.job.unplaceable.
 */
const contracts = require('openvibe-contracts');
const { place, plan, optionKey } = require('openvibe-sdk/placement');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const { requirementsDefault, WAITING } = require('../util');
const { PROVIDER: BROWSER_PROVIDER } = require('./browser-provider');

/** The offer `provider` names that route to an external adapter, never to Bot. */
const EXTERNAL_PROVIDERS = new Set([BROWSER_PROVIDER]);

/** Latency classes that may use the worker slots RUN_INTERACTIVE_RESERVE_SLOTS keeps; background and bulk may not. */
const URGENT = new Set(['interactive', 'realtime', 'critical']);

/** Every placed and running job: one read a tick (the poller's shared list), or one per choose() outside a tick. */
const ACTIVE = "SELECT node_id, class, COALESCE((job->>'placed_at')::bigint, 0) AS placed_at FROM run_jobs WHERE state IN ('placed', 'running') AND node_id IS NOT NULL";
/**
 * One machine's taken slots of one class, read right before a send: its placed and running jobs, and the queued jobs
 * a placer claimed a slot there for in the last SEAT_HOLD_MS (sent, or being sent, and not recorded yet).
 */
const TAKEN = `SELECT id, CASE WHEN state = 'queued' THEN (job->'seat'->>'at')::bigint ELSE COALESCE((job->>'placed_at')::bigint, 0) END AS placed_at
    FROM run_jobs WHERE class = $2 AND ((state IN ('placed', 'running') AND node_id = $1)
        OR (state = 'queued' AND job->'seat'->>'node' = $1 AND (job->'seat'->>'at')::bigint > $3 AND id <> $4))`;
/** How long a slot claim holds without the placement that follows it (a send that timed out may still have landed). */
const SEAT_HOLD_MS = 60_000;
/** The free slots an offer reported, kept on the copy withCapacity() lowers, so a claim compares against the report. */
const REPORTED = Symbol('reported slots');

/** A job's network (run.job-create-request@1 egress, platform.job@1 net) that reaches past the machine: open or listed hosts. */
const NETWORKED = new Set(['public', 'openvibe-only']);
/** The waiting reason of a job that only a machine lending its connection could take (util WAITING). */
const NO_CONNECTION = 'run.no_connection_lent';

/** The reserved Fabric capability of a runtime class (platform.runtime-class@1; ADR-046). */
const workerCapability = (runtimeClass) => `worker:${runtimeClass}`;

class PlacementError extends Error {
    constructor(code, detail, { retryable = true } = {}) {
        super(detail || code);
        this.name = 'PlacementError';
        this.code = code;
        this.detail = detail;
        this.retryable = retryable;
    }
}

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/**
 * The reasons place() gives for excluding a user-owned machine that is not this job's person. Run's public answer
 * never lists other people's machines, so those entries are dropped and only a count says they existed.
 */
const OTHER_MACHINE_REASONS = new Set([
    "another person's machine",
    'a user-owned machine has no owner',
    'a user-owned machine needs its owner',
]);

/** The explanation safe to store and answer: no other person's machine in `rejected`; a count instead. */
function publicExplain(explain) {
    if (!explain || typeof explain !== 'object') return null;
    const rejected = [];
    let others = 0;
    for (const entry of (Array.isArray(explain.rejected) ? explain.rejected : [])) {
        if (OTHER_MACHINE_REASONS.has(String(entry && entry.why))) { others++; continue; }
        rejected.push(entry);
    }
    return {
        line: explain.line,
        ranked: Array.isArray(explain.ranked) ? explain.ranked : [],
        rejected,
        others_hidden: others,
    };
}

/** A candidate's human name for the line: the machine's or provider's name Run has, else a plain fallback. */
function displayNameOf(offer, person) {
    const named = (offer.detail && typeof offer.detail.name === 'string' && offer.detail.name)
        || (typeof offer.name === 'string' && offer.name)
        || (typeof offer.machine_name === 'string' && offer.machine_name)
        || null;
    if (offer.trust === 'user-owned' && offer.owner === person) return named || 'your machine';
    return named || offer.provider || (offer.detail && offer.detail.provider) || 'the cloud pool';
}

/** The person a job was requested by (`user:usr_…`, as Run stores the requester), or null for a service or an app. */
const personOf = (requester) => (/^user:(usr_[0-9A-HJKMNP-TV-Z]{26})$/.exec(String(requester || '')) || [])[1] || null;

// Use one rule for placement, quoted capacity, the desk list and fresh pins.
function createContributorCheck({ config, db, now, placementChoices }) {
    /**
     * Contributor terms (plan new 339, server/contributor-choices.js), with RUN_CONTRIBUTOR_TERMS=on: a community machine
     * is someone else's computer lent through OpenVibe Link, so a job goes there only while a person's terms in force
     * (contributors.inForce(): the machines they own now) name that machine, the job's class among the kinds, and the
     * hour now (UTC) inside one of their windows. Terms Run cannot honour yet keep the machine out: an audience other
     * than everyone (followers and groups are not read) and a price (nothing pays the contributor yet). No terms is no.
     * A read that fails (Run's database, Network's list of whose machine is whose) is a PlacementError: the job stays
     * queued, never placed on a guess. `memo` (the tick's) reads each person once a tick; the check before the send
     * passes none, so it reads afresh. Off, nothing changes. → boolean
     */
    return async function contributorAllows(offer, row, memo = null) {
        if (!config.dispatch?.contributorTerms || !offer || offer.trust !== 'community') return true;
        const contributors = placementChoices && placementChoices.contributors;
        const node = typeof offer.node_id === 'string' ? offer.node_id : '';
        if (!db || !contributors || !node) return false;
        let rows;
        try { rows = await db.many("SELECT subject FROM run_contributor_choices WHERE enabled AND terms->'machines' @> jsonb_build_array($1::text) ORDER BY subject", [node]); } catch (e) {
            throw new PlacementError('run.placement.unavailable', 'Run could not read the contributors\' terms');
        }
        for (const { subject } of rows) {
            let terms;
            try {
                if (!memo) terms = await contributors.inForce(subject);
                else {
                    if (!memo.has(subject)) memo.set(subject, contributors.inForce(subject));
                    terms = await memo.get(subject);
                }
            } catch (e) {
                throw new PlacementError('run.placement.unavailable', `Run could not read whose machine ${node} is`);
            }
            const hour = new Date(now()).getUTCHours();
            const has = (list, v) => Array.isArray(list) && list.includes(v);
            if (terms && terms.enabled && has(terms.machines, node) && has(terms.kinds, row.class)
                && Array.isArray(terms.hours) && terms.hours.some((w) => w && w.start <= hour && hour < w.end)
                && terms.audience === 'everyone' && terms.price && terms.price.credits === 0) return true;
        }
        return false;
    };
}

/**
 * createPlacement({ config, fetchImpl, now, log, providers }) → { choose, offers, status }. `providers` maps
 * the name of each external adapter that is on to the classes it runs ({ 'browser-provider': ['browser'] }).
 */
function createPlacement({ config, db = null, fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, providers = {}, outcomes = null, priors = null, choices = null } = {}) {
    // Whose machines (12-13, server/placement-choices.js): community machines only for a person who chose them.
    const placementChoices = choices || require('../placement-choices').createPlacementChoices({ db, now });
    const contributorAllows = createContributorCheck({ config, db, now, placementChoices });
    const { url } = config.network;
    const offersUrlOf = (kind) => `${url}/api/v1/offers?kind=${kind}`;
    const offersUrl = offersUrlOf('node');
    const { offersTtlMs, timeoutMs } = config.dispatch;
    const caches = new Map();   // kind → { at, offers, fetched }
    const external = Object.entries(providers).filter(([name, classes]) => EXTERNAL_PROVIDERS.has(name) && Array.isArray(classes) && classes.length);
    // A person's own machines (contracts 0.161.0): never on the public list, read from Network's internal one with
    // network.registry.read, owner included. Without Run's client secret there are none to place on.
    const { clientId, clientSecret } = obj(config.oauth);
    const registryTokens = clientSecret
        ? createServiceTokenClient({ tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId, clientSecret, audience: 'openvibe.network', scope: 'network.registry.read', fetch: fetchImpl, now })
        : null;
    let owned = { at: 0, offers: [] };
    /**
     * Whose jobs may use a machine's internet connection (platform.resource-offer@1 network_for, Contracts 0.523.0):
     * 'everyone', or 'owner' for its owner's own jobs only. An offer that does not say is 'owner', except on a machine
     * Run rented, which is what its offer says. A job with no network goes anywhere; one that may reach the internet
     * goes to an 'owner' machine only when it is the job of the person its user-owned offer names. `ctx` keeps what
     * was read for the next offer: rented (machine ids) and owners (machine → person); fresh reads them afresh. → boolean
     */
    async function lends(offer, row, ctx = {}) {
        if (!NETWORKED.has(obj(row.job).net) || !offer || offer.kind !== 'node') return true;
        let lent = offer.network_for;
        if (!lent) {
            if (!ctx.rented) ctx.rented = new Set(db ? (await db.many("SELECT machine FROM run_compute_rentals WHERE state <> 'released' AND machine IS NOT NULL")).map((r) => r.machine) : []);
            lent = ctx.rented.has(offer.node_id) ? 'everyone' : 'owner';
        }
        if (lent === 'everyone') return true;
        const person = personOf(row.requester);
        if (!person) return false;
        if (offer.trust === 'user-owned') return offer.owner === person;
        if (!ctx.owners) ctx.owners = new Map((await ownedOffers(ctx.fresh ? { maxAgeMs: 0 } : {})).map((o) => [o.node_id, o.owner]));
        return ctx.owners.get(offer.node_id) === person;
    }
    // Who claims a slot (claim()): this placer's own claims never keep its own job from a retry.
    const placer = `plc_${require('node:crypto').randomBytes(8).toString('hex')}`;
    /**
     * Every live user-owned node offer that names its owner, from the internal list, cached like the public ones.
     * withDown: who owns which machine, offline ones too (contributor terms): Network leaves an offer marked down out
     * of that list unless asked for status=down, so both are read, always afresh and never into the cache, which
     * placement keeps to the machines that are not down.
     */
    async function ownedOffers({ maxAgeMs = offersTtlMs, withDown = false } = {}) {
        if (!registryTokens) return [];
        const href = `${config.network.internalUrl}/internal/resources?kind=node&trust=user-owned`;
        if (withDown) {
            const [live, down] = await Promise.all([readOwned(href), readOwned(`${href}&status=down`)]);
            // A machine on the live list is whoever that list names; a down one only when its offers agree on the owner.
            const isLive = new Set(live.map((o) => o.node_id));
            const owners = new Map();
            for (const o of down) if (!isLive.has(o.node_id)) owners.set(o.node_id, (owners.get(o.node_id) || new Set()).add(o.owner));
            return [...live, ...down.filter((o) => !isLive.has(o.node_id) && owners.get(o.node_id).size === 1)];
        }
        if (owned.at && now() - owned.at < maxAgeMs) return owned.offers;
        const good = await readOwned(href);
        owned = { at: now(), offers: good };
        return good;
    }
    /** One read of the internal user-owned list: its offers that match the contract and name their owner. */
    async function readOwned(href) {
        let res;
        try {
            res = await fetchImpl(href, { headers: { Accept: 'application/json', ...(await registryTokens.authHeaders()) }, signal: AbortSignal.timeout(timeoutMs) });
        } catch (e) {
            const why = e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? `no answer within ${timeoutMs} ms` : 'unreachable';
            throw new PlacementError('run.dispatch.no_offers', `Network did not answer for the people's own machines (${why})`);
        }
        if (!res.ok) throw new PlacementError('run.dispatch.no_offers', `Network answered HTTP ${res.status} for the people's own machines`);
        const doc = await res.json().catch(() => null);
        const list = doc && Array.isArray(doc.offers) ? doc.offers : null;
        if (!list) throw new PlacementError('run.dispatch.no_offers', 'the internal offers answer carries no offers array');
        const good = list.filter((o) => {
            if (!contracts.validate('platform.resource-offer@1', o).valid) {
                log.warn(`[Run] offer ${obj(o).offer_id || '?'} does not match platform.resource-offer@1: dropped`);
                return false;
            }
            return o.trust === 'user-owned' && typeof o.owner === 'string' && o.kind === 'node' && typeof o.node_id === 'string' && o.node_id.length > 0;
        });
        return good;
    }

    /** The published offers of one kind, cached briefly. A Network that does not answer is a retryable error. */
    async function offers(kind = 'node', { maxAgeMs = offersTtlMs } = {}) {
        const cache = caches.get(kind) || { at: 0, offers: [], fetched: 0 };
        if (cache.at && now() - cache.at < maxAgeMs) return cache.offers;
        const href = registryTokens
            ? `${config.network.internalUrl}/internal/resources?kind=${kind}`
            : offersUrlOf(kind);
        const headers = { Accept: 'application/json' };
        if (registryTokens) Object.assign(headers, await registryTokens.authHeaders());
        let res;
        try {
            res = await fetchImpl(href, { headers, signal: AbortSignal.timeout(timeoutMs) });
        } catch (e) {
            const why = e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? `no answer within ${timeoutMs} ms` : 'unreachable';
            throw new PlacementError('run.dispatch.no_offers', `Network did not answer for the resource offers (${why})`);
        }
        if (!res.ok) throw new PlacementError('run.dispatch.no_offers', `Network answered HTTP ${res.status} for the resource offers`);
        const doc = await res.json().catch(() => null);
        const list = doc && Array.isArray(doc.offers) ? doc.offers : null;
        if (!list) throw new PlacementError('run.dispatch.no_offers', 'the resource offers answer carries no offers array');
        const good = [];
        for (const offer of list) {
            // Validate what Network published against the released contract before plan() ever sees it; an
            // offer that does not match is dropped, never placed on.
            if (!contracts.validate('platform.resource-offer@1', offer).valid) {
                log.warn(`[Run] offer ${obj(offer).offer_id || '?'} does not match platform.resource-offer@1: dropped`);
                continue;
            }
            good.push(offer);
        }
        caches.set(kind, { at: now(), offers: good, fetched: good.length });
        return good;
    }

    /**
     * Whether a job may be pinned to this machine now (Codes C9c): a machine of the requester's own (a user-owned
     * offer names them), advertising the class, and up. Run refuses a pinned job when it is not — never places it
     * somewhere else. A caller at submit asks with fresh: true (one read, not the poller's cached one); the
     * placement loop asks from its cache, and a machine that went offline between the two simply keeps the job
     * queued here until it is back or the job's ttl runs out.
     *
     * @returns {Promise<{ok: boolean, offer?: object, code?: string, detail?: string}>}
     */
    async function pinStatus(nodeId, runtimeClass, requester = null, { fresh = false, net = 'none' } = {}) {
        const want = workerCapability(runtimeClass);
        if (!/^dev_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(nodeId || ''))) {
            return { ok: false, code: 'run.job.node_offline', detail: 'node must be a machine id (dev_…)' };
        }
        const age = fresh ? 0 : offersTtlMs;
        if (db && await db.maybe("SELECT id FROM run_compute_rentals WHERE machine=$1 AND state IN ('draining','releasing','uncertain','release_failed') LIMIT 1", [nodeId])) return { ok: false, code: 'run.job.node_offline', detail: 'the machine is draining' };
        // One machine can publish several offers (a Link's worker classes in one, its browser in another, 12-10:
        // ov-node-01's browser offer came first and every Codes sign-in pinned there read "does not run code jobs").
        // The offer that runs this class is the one; without one, the first still says why.
        const mine = [...(await offers('node', { maxAgeMs: age })), ...(await ownedOffers({ maxAgeMs: age }))]
            .filter((o) => o && o.kind === 'node' && o.node_id === nodeId);
        const runs = (o) => (o.capabilities || []).includes(want);
        const offer = mine.find((o) => runs(o) && o.health && o.health.status === 'up') || mine.find(runs) || mine[0];
        if (!offer) return { ok: false, code: 'run.job.node_offline', detail: `machine ${nodeId} is not connected to Run` };
        if (offer.trust === 'user-owned') {
            const person = personOf(requester);
            if (!person || offer.owner !== person) return { ok: false, code: 'run.job.node_offline', detail: `machine ${nodeId} is not one of yours` };
        }
        if (offer.trust === 'community') {
            // A failed read of the person's choice is not "community off": nothing is decided, it is a retry.
            const person = personOf(requester);
            let community = false;
            if (person) {
                try { community = (await placementChoices.get(person, { strict: true })).community; } catch (e) {
                    throw new PlacementError('run.placement.unavailable', 'Run could not read the person\'s choice of machines');
                }
            }
            if (!community) return { ok: false, code: 'run.job.community_off', detail: `machine ${nodeId} is a community machine; turn on community machines to use it` };
        }
        if (!(offer.capabilities || []).includes(want)) return { ok: false, code: 'run.job.worker_failed', detail: `machine ${nodeId} does not run ${runtimeClass} jobs` };
        if (!offer.health || offer.health.status !== 'up') return { ok: false, code: 'run.job.node_offline', detail: `machine ${nodeId} is not connected` };
        if (!(await lends(offer, { job: { net }, requester }, { fresh }))) return { ok: false, code: NO_CONNECTION, detail: WAITING[NO_CONNECTION] };
        // At submit refuse an unavailable class. Already queued pins still wait for terms to reopen in choose().
        if (fresh && !await contributorAllows(offer, { class: runtimeClass })) {
            return { ok: false, code: 'run.job.worker_failed', detail: 'this community machine does not offer that job right now' };
        }
        return { ok: true, offer };
    }

    /**
     * Adjust candidate offers' free worker slots against the jobs Run has placed since the offer was reported.
     * platform.resource-offer@1 defines capacity.workers as free slots at updated_at; jobs already active when the
     * machine reported are reflected in that number. Compare the offer's report time with the job's stable
     * placed_at (never updated_at, which mirroring bumps on every poll), so only jobs Run placed at or after the
     * report are subtracted (an offer without updated_at counts all active jobs).
     *
     * The interactive reserve (RUN_INTERACTIVE_RESERVE_SLOTS, 0 by default): a background or bulk job sees that many
     * fewer free slots, so a long CI job cannot take the slot live captions need, and it waits queued. The machine's
     * size is what Run can back (its free slots now plus Run's own jobs on it, a floor), and one slot is always left
     * to everyone, so a one-slot machine is never closed to background work.
     */
    async function withCapacity(list, row, tick = null) {
        if (!db) return list;
        const capped = list.some((o) => o && o.kind === 'node' && o.capacity && o.capacity.workers && Number.isInteger(o.capacity.workers[row.class]));
        if (!capped) return list;
        // In a tick the list is read once and shared by its jobs; claim() adds each slot the tick takes.
        const active = tick ? (tick.active || (tick.active = await db.many(ACTIVE))) : await db.many(ACTIVE);
        const reserve = reserveOf(row);
        return list.map((o) => {
            if (!o || o.kind !== 'node' || !o.capacity || !o.capacity.workers) return o;
            const slots = o.capacity.workers[row.class];
            if (!Number.isInteger(slots)) return o;
            const free = freeOf(o, slots, active.filter((r) => r.node_id === o.node_id && r.class === row.class), reserve);
            if (free === slots) return o;
            return { ...o, capacity: { ...o.capacity, workers: { ...o.capacity.workers, [row.class]: free } }, [REPORTED]: slots };
        });
    }
    const reserveOf = (row) => (URGENT.has(obj(obj(row.job).requirements).latency_class) ? 0 : (config.dispatch.interactiveReserve || 0));
    /** The slots left on a machine that reported `slots` free at its updated_at, given Run's jobs on it of that class. */
    function freeOf(o, slots, mine, reserve) {
        const reportedAt = Date.parse(o.updated_at || '');
        const used = mine.filter((r) => !Number.isFinite(reportedAt) || Number(r.placed_at) >= reportedAt).length;
        const open = Math.max(0, slots - used);
        const held = Math.max(0, Math.min(reserve, open + mine.length - 1));
        return Math.max(0, open - held);
    }
    /** What claim() needs of a chosen node offer that reports free slots of the job's class; null when it reports none. */
    function seatOf(o, row) {
        const slots = o[REPORTED] ?? o.capacity?.workers?.[row.class];
        if (!db || o.kind !== 'node' || !Number.isInteger(slots)) return null;
        return { node_id: o.node_id, class: row.class, slots, updated_at: o.updated_at || null };
    }

    /**
     * Take the chosen slot for this job right before it is sent, or answer false and leave the job queued. The machine
     * alone is read again under a lock of its own, so a second poller (another Run process) that read the same free
     * slot waits here and then sees this one's claim; the claim is the job's own `seat` (node, time, placer), kept in
     * its row until it is placed, and a job another placer is sending right now is not sent twice. Every send claims
     * its job, also one to a machine that states no slots or to an external provider: only the slot check needs the
     * slots. → boolean
     */
    async function claim(row, chosen, tick = null) {
        if (!db || !chosen) return true;
        const seat = chosen.seat || null;
        const node = seat ? seat.node_id : chosen.node_id;
        if (typeof node !== 'string' || !node) return true;
        const at = now();
        const mark = (t) => t.maybe(
            `UPDATE run_jobs SET job = job || jsonb_build_object('seat', jsonb_build_object('node', $2::text, 'at', $3::bigint, 'by', $4::text))
             WHERE id = $1 AND state = 'queued' AND (job->'seat' IS NULL OR job->'seat'->>'by' = $4 OR (job->'seat'->>'at')::bigint <= $5) RETURNING id`,
            [row.id, node, at, placer, at - SEAT_HOLD_MS]);
        // No slots to count: the job's own row is the only thing two placers race for, and its UPDATE takes it once.
        if (!seat) return Boolean(await mark(db));
        const ok = await db.tx(async (t) => {
            await t.maybe('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`run:seat:${seat.node_id}:${seat.class}`]);
            const taken = await t.many(TAKEN, [seat.node_id, seat.class, at - SEAT_HOLD_MS, row.id]);
            if (tick && tick.active) {
                // What this read found is newer than the tick's list: the machine's rows are replaced by it.
                tick.active = [...tick.active.filter((r) => !(r.node_id === seat.node_id && r.class === seat.class)),
                    ...taken.map((r) => ({ node_id: seat.node_id, class: seat.class, placed_at: r.placed_at }))];
            }
            if (freeOf(seat, seat.slots, taken, reserveOf(row)) <= 0) return false;
            return Boolean(await mark(t));
        });
        if (ok && tick && tick.active) tick.active.push({ node_id: seat.node_id, class: seat.class, placed_at: at });
        return ok;
    }

    /**
     * Right before the send (server/jobs/poller.js): the chosen machine is asked about again, afresh, since the terms
     * may have been turned off or the machine changed hands while the job waited. A job that may reach the internet
     * reads the machine's offer again too: its owner may have stopped lending the connection (why.code says so then).
     * → boolean; throws PlacementError.
     */
    async function confirm(row, chosen, why = null) {
        if (!(await contributorAllows(chosen, row))) return false;
        if (!NETWORKED.has(obj(row.job).net) || !chosen || chosen.kind !== 'node') return true;
        const offer = [...(await offers('node', { maxAgeMs: 0 })), ...(await ownedOffers({ maxAgeMs: 0 }))]
            .find((o) => o && o.kind === 'node' && o.offer_id === chosen.offer_id && o.node_id === chosen.node_id);
        if (!offer) return false;
        if (await lends(offer, row, { fresh: true })) return true;
        if (why) why.code = NO_CONNECTION;
        return false;
    }

    /**
     * The node to run this job on, or null when no offer is eligible. The requirements are the job's own
     * (the contract's default was filled in at submit), plus the class it runs. A job that names a machine
     * (Codes C9c) is placed only there: the placer is not asked, and a machine that is not usable is an error,
     * never a quieter placement somewhere else. Null because only machines that keep their connection for their owner
     * could take it sets why.code (run.no_connection_lent).
     */
    async function choose(row, { tick = null, why = null } = {}) {
        const want = workerCapability(row.class);
        const pinned = typeof obj(row.job).node === 'string' ? obj(row.job).node : null;
        if (pinned) {
            const status = await pinStatus(pinned, row.class, row.requester, { net: obj(row.job).net });
            // Pinned to a machine that stopped lending its connection: the job waits there, never moves.
            if (status.code === NO_CONNECTION) { if (why) why.code = NO_CONNECTION; return null; }
            if (!status.ok) throw new PlacementError(status.code, status.detail, { retryable: status.code === 'run.job.node_offline' });
            const o = (await withCapacity([status.offer], row, tick))[0];
            const pinnedSlots = o.capacity?.workers?.[row.class];
            if (Number.isInteger(pinnedSlots) && pinnedSlots <= 0) return null;   // pinned machine full: wait queued, never move
            const placedOffer = o;
            // Pinned to a community machine its contributor does not offer for this job now: it waits queued, never moves.
            if (!(await contributorAllows(placedOffer, row, tick ? (tick.contributors || (tick.contributors = new Map())) : null))) return null;
            return {
                node_id: placedOffer.node_id, provider: placedOffer.provider ?? null, region: placedOffer.region ?? null, kind: placedOffer.kind,
                offer_id: placedOffer.offer_id, trust: placedOffer.trust, reasons: [`pinned to ${placedOffer.node_id}`],
                option_key: optionKey(placedOffer), step_kind: row.class, seat: seatOf(placedOffer, row),
                explain: publicExplain({ line: `On ${displayNameOf(placedOffer, personOf(row.requester))}: this job was pinned there.`, ranked: [], rejected: [] }),
            };
        }
        const requirements = { ...obj(row.job).requirements || requirementsDefault(row.class) };
        const userOwnedNamed = Array.isArray(requirements.trust) && requirements.trust.includes('user-owned');
        // A user-owned offer is a person's own machine: eligible only for that person's own job, and only when the job
        // names user-owned (contracts 0.161.0). The public list carries none; one that slipped in is never used, since
        // only the internal read states the owner this rule needs.
        const trusted = (o) => (o.capabilities || []).includes(want) && o.trust !== 'user-owned';
        let candidates = (await offers('node')).filter((o) => o.kind === 'node'
            && typeof o.node_id === 'string' && o.node_id.length > 0
            && !EXTERNAL_PROVIDERS.has(o.provider)
            && trusted(o));
        const person = personOf(row.requester);
        // Official machines unless this person chose community ones too; a service's own job never goes to one (12-13).
        if (!(person && await placementChoices.allowsCommunity(person))) candidates = candidates.filter((o) => o.trust !== 'community');
        if (userOwnedNamed && person) {
            candidates.push(...(await ownedOffers()).filter((o) => o.owner === person && (o.capabilities || []).includes(want)
                && !EXTERNAL_PROVIDERS.has(o.provider)));
        }
        // An external provider that runs this class: its kind=provider offers are candidates too.
        const names = new Set(external.filter(([, classes]) => classes.includes(row.class)).map(([name]) => name));
        if (names.size) {
            candidates.push(...(await offers('provider')).filter((o) => o.kind === 'provider' && names.has(o.provider)
                && typeof o.offer_id === 'string' && o.offer_id.length > 0 && o.offer_id.length <= 128
                && trusted(o)));
        }
        if (!candidates.length) return null;
        const req = { ...requirements, capabilities: [...new Set([...(requirements.capabilities || []), want])] };
        contracts.assertValid('platform.workload-requirements@1', req);
        let computeDecision = null;
        const rentals = db ? await db.many("SELECT * FROM run_compute_rentals WHERE state <> 'released'") : [];
        if (db) {
            const draining = new Set(rentals.filter(r => ['draining','releasing','uncertain','release_failed'].includes(r.state)).map(r => r.machine));
            candidates = candidates.filter(o => !draining.has(o.node_id));
        }
        // A sandbox enrolled under the operator's Bot identity is still third-party compute.
        // Apply provider scope and trust before the planner's privacy checks, even for ordinary jobs.
        candidates = candidates.flatMap(o => {
            const rental = rentals.find(r => r.machine === o.node_id);
            const pc = rental && config.compute?.providers[rental.provider];
            if (!pc?.managed) return [o];
            if (rental.pool !== config.compute.job_pool || !pc.enabled || !pc.allowed_kinds.includes(row.class)
                || (pc.promotion_expires && !(Date.parse(pc.promotion_expires) > now()))) return [];
            return [{ ...o, trust: 'partner', owner: undefined }];
        });
        // A community machine only while its contributor's terms in force offer it for this job (RUN_CONTRIBUTOR_TERMS).
        if (config.dispatch.contributorTerms && candidates.some((o) => o.trust === 'community')) {
            const memo = tick ? (tick.contributors || (tick.contributors = new Map())) : new Map();
            const kept = [];
            for (const o of candidates) if (await contributorAllows(o, row, memo)) kept.push(o);
            candidates = kept;
        }
        // A machine's offer carries its free worker slots at updated_at (contract capacity.workers); subtract only
        // the placed/running jobs Run added since that report so plan() holds overflow queued.
        candidates = await withCapacity(candidates, row, tick);
        // A job that may reach the internet: only machines that lend it their connection (network_for).
        const unlent = [];
        if (NETWORKED.has(obj(row.job).net)) {
            const ctx = { rented: new Set(rentals.map((r) => r.machine)) };
            const kept = [];
            for (const o of candidates) (await lends(o, row, ctx) ? kept : unlent).push(o);
            candidates = kept;
        }
        // Nothing placed, yet a machine the connection rule left out fits the job: that rule alone is why it waits.
        const waits = () => {
            if (why && unlent.length && plan(req, unlent, { now: now() }).candidates.some((c) => c.eligible)) why.code = NO_CONNECTION;
            return null;
        };
        if (!candidates.length) return waits();
        const poolId = config.compute && config.compute.job_pool;
        const pool = poolId && config.compute.pools[poolId];
        if (pool) {
            const saved = db && await db.maybe('SELECT strategy FROM run_compute_pools WHERE id=$1', [poolId]);
            const hard = plan(req, candidates, { now: now() });
            const eligible = new Set(hard.candidates.filter(c => c.eligible).map(c => c.id));
            const ms = candidates.filter(o => eligible.has(o.offer_id)).filter(o => {
                const rental = rentals.find(r => r.machine === o.node_id);
                const pc = rental && config.compute.providers[rental.provider];
                return !pc?.managed || (pc.enabled && pc.allowed_kinds.includes(row.class) && (!pc.promotion_expires || Date.parse(pc.promotion_expires) > now()));
            }).map(o => {
                const rental = rentals.find(r => r.machine === o.node_id);
                const quote = rental ? (typeof rental.quote === 'string' ? JSON.parse(rental.quote) : rental.quote) : {};
                const v = { ...(config.compute.inventory[o.node_id] || {}), ...(rental ? { tier: quote.tier || 'partner', hourly: Number(rental.hourly_micros)/1e6, currency:rental.currency, gpu_mb:quote.gpu_mb } : {}) };
                return { ...v, id: o.offer_id, owner: o.owner, tier: rental ? (quote.tier || 'partner') : o.trust === 'user-owned' ? 'own' : o.trust === 'community' ? 'community' : o.trust === 'first-party' ? (v.tier || 'dedicated') : 'partner',
                    health: o.health.status, region: o.region, currency: v.currency || 'USD', hourly: v.hourly ?? (o.trust === 'user-owned' ? 0 : null),
                    free_ram_mb: o.capacity?.memory?.available_mb ?? v.free_ram_mb ?? 0,
                    free_slots: o.capacity?.workers?.[row.class] ?? v.free_slots ?? 0,
                    latency_ms: o.latency_ms?.p95, gpu_mb: o.capacity?.gpu?.memory_mb ?? v.gpu_mb };
            });
            const strategy = { cheapest: 'cheapest', 'lowest-latency': 'fastest', private: 'private', 'first-party-only': 'private' }[req.objective] || saved?.strategy || pool.strategy;
            computeDecision = require('openvibe-sdk/compute').choose({ strategy, owner: person, kind: row.class,
                ram_mb: req.resources?.memory_mb, region: req.region, public_egress: pool.public_egress !== false }, ms, pool, { now: now() });
            candidates = candidates.filter(o => o.offer_id === computeDecision.selected);
        }

        // Placement A1: Bench's priors per option key (an hour's cache), the person's learned counts (one read) and the
        // job's class as the step kind. An unreadable table or a quiet Bench leaves the defaults, never a failed placement.
        const learned = outcomes && person ? await outcomes.forPerson(person) : [];
        const scores = priors ? await priors.forStep(row.class) : {};
        const priorMap = {};
        const displayNames = {};
        for (const o of candidates) {
            const model = (o.detail && o.detail.model) || o.model;
            if (model && scores[model] != null) priorMap[optionKey(o)] = scores[model];
            displayNames[o.offer_id] = displayNameOf(o, person);
        }
        const placed = place(req, candidates, {
            now: now(), person, step: { kind: row.class }, priors: priorMap, outcomes: learned,
            names: displayNames, current: requirements.authority || null,
        });
        const result = placed.result;
        let chosen = result.selected ? candidates.find((o) => o.offer_id === result.selected) : null;
        let ownRetry = null;
        // Nothing meets the learned bar ("Ask before going ahead?"), and a queued job has no one to ask. A person's own
        // machine costs nothing to try again, so their job goes there, said so in the reasons; anything else still waits
        // (11-18: one failed linux job, a misconfigured function, left the operator's only node at 47% and every later
        // job of that class unplaceable).
        if (!chosen && placed.fallback && person) {
            const fb = candidates.find((o) => o.offer_id === placed.fallback.id);
            if (fb && fb.trust === 'user-owned' && fb.owner === person) {
                chosen = fb;
                ownRetry = `below the learned bar (${Math.round(Number(placed.fallback.success) * 100)}% expected), but it is the person's own machine: tried again`;
            }
        }
        if (!chosen) {
            if (log && log.debug) log.debug(`[Run] job ${row.id}: no eligible offer for ${want} (${result.reasons.join('; ')})`);
            return waits();
        }
        return {
            // A provider offer has no device: its own id stands for where the job went (the read result's node).
            node_id: chosen.kind === 'provider' ? (chosen.node_id || chosen.offer_id) : chosen.node_id,
            provider: chosen.provider ?? null, region: chosen.region ?? null, kind: chosen.kind,
            offer_id: chosen.offer_id, trust: chosen.trust, reasons: [...result.reasons, ...(ownRetry ? [ownRetry] : []), ...(computeDecision ? [...computeDecision.reasons, `estimated ${computeDecision.hourly} ${computeDecision.currency}/hour`] : [])],
            option_key: optionKey(chosen), step_kind: row.class, seat: seatOf(chosen, row),
            explain: publicExplain({ line: placed.line, ranked: placed.ranked, rejected: placed.rejected }),
        };
    }

    return {
        choose,
        claim,
        confirm,
        pinStatus,
        offers,
        ownedOffers,
        workerCapability,
        status: () => {
            const cache = caches.get('node') || { at: 0, fetched: 0 };
            return {
                offers_url: offersUrl, cached: cache.fetched, fetched_at: cache.at ? new Date(cache.at).toISOString() : null, ttl_ms: offersTtlMs,
                providers: external.map(([name, classes]) => ({ provider: name, classes, cached: (caches.get('provider') || { fetched: 0 }).fetched })),
            };
        },
    };
}

module.exports = { createContributorCheck, createPlacement, PlacementError, workerCapability, EXTERNAL_PROVIDERS, NETWORKED, NO_CONNECTION, personOf, publicExplain, displayNameOf, OTHER_MACHINE_REASONS, ACTIVE, TAKEN };
