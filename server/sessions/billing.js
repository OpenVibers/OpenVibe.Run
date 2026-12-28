'use strict';

/**
 * A desktop's money (plan 281, the decision of 12-07: a price shown is not yet Billing). A desktop on OpenVibe's own
 * machines (trust first-party) is held at OpenVibe.Billing against the person's own price before its desk is leased,
 * and settled for the desk time Run actually metered when it ends. Your own Link machines and community hosts are not
 * charged here, and the free allowance, cheaper offers and ranking are other decisions, not this one.
 *
 * Off unless RUN_DESKTOP_BILLING=1. On without RUN_BILLING_URL or OV_OAUTH_CLIENT_SECRET, no desktop starts on
 * OpenVibe's machines (it waits placing): nothing runs unpaid because a setting is missing. The switch governs new
 * holds only: a hold already taken is kept alive, settled or released with the switch off too.
 *
 *   createDesktopBilling({ config, db, fetchImpl, now, log }) → { on, enabled, reachable, note, charged(row, host),
 *       hold(row), quote(owner), keepDue(lapse), settle(row), settleDue() }
 *
 * CONSENT. The person approves the most an hour they pay when they ask for the desktop (POST /sessions
 * ?approved_hour_nano=, their own token; kept in billing_max_hour_nano). Without it no desktop is placed on a machine
 * that charges; a price above it ends the session with the new price and nothing held.
 * PRICE. Billing's computer.hour for the person (GET /internal/credits/prices/<usr_…>: the lower of today's and the one
 * in force on their lock day), integer nano-USD an hour. A price of 0 is free: no hold.
 * QUOTE, then HOLD. The price and the hold, ceil(ttl_s × hour / 3600), are written down (billing_state quoted) before
 * Billing is asked, and every ask sends that same request (key run-desktop:<session>, the same fingerprint): a reply
 * lost on the way, or a local write that failed after Billing answered, is asked again and Billing replays the one hold.
 * Only a receipt that is billing.credit-hold-create-result@1 and holds exactly the quoted amount lets the desk be
 * leased. Billing's 402 ends the session with a plain reason; billing.not_enabled (paying is not open to this person
 * yet): free, as Pricing says today; anything else (no answer, or an answer Run could not write down): the session
 * waits placing, and the same request is asked again in its turn (billing_retry_at, as a settle's retry).
 * KEEP. A hold lives for Billing's lease. Its own lane (keepDue, apart from placement) extends every open session's hold
 * by 0 when under half a minute remains (Billing gives it a minute). A hold Billing has closed, or one that cannot be
 * extended with under 15 s left, stops a starting or running desk (lapse) before it runs unpaid; a desktop still
 * waiting for a machine whose hold Billing has closed ends, nothing charged, rather than stay first in the lane's turn.
 * A desk that fell back to a machine that does not charge gives its hold back at once (in its turn when Billing could
 * not take it). Starting and running desks on OpenVibe's machines go first in that lane, waiting desktops last.
 * SETTLE. The metered desk time (the same seconds as its usage readings) in milliseconds at the held price,
 * ceil(ms × hour / 3 600 000), never more than the hold, sent the way OpenVibe.AI sends gpu-second@1. What is kept is
 * Billing's receipt (billing.credit-hold-settle-result@1): its charge, its shortfall, its journal id. A receipt that is
 * not one, or charges more than was asked, and a hold Billing had already closed, are kept as unresolved with Billing's
 * answer; never as "nothing charged". A session that never ran on OpenVibe's machines is released.
 * RETRY. A settle or release Billing cannot take now waits its turn (billing_retry_at, doubling from 5 s to 15 min):
 * one that keeps failing goes behind the newer ones instead of blocking them.
 */
const crypto = require('crypto');
const contracts = require('openvibe-contracts');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const store = require('./store');

const CAPABILITIES = ['billing.credit.hold.create', 'billing.credit.hold.extend', 'billing.credit.hold.settle', 'billing.credit.hold.release'];
const RATE_VERSION = 'computer-second@1';
const ITEM = 'computer.hour';
// Billing's extendHold makes a lease the later of its own and a minute from now, so a hold renewed with under a minute
// left would still have under a minute and be renewed again on every tick: it is renewed with under half a minute left.
const RENEW_MS = 30_000;
const GUARD_MS = 15_000;
const HOUR_MS = 3_600_000n;
const DUE_PER_TICK = 20;
const RETRY_MIN_MS = 5_000;
const RETRY_MAX_MS = 15 * 60_000;
const HOLD_ID = /^hld_[0-9A-HJKMNP-TV-Z]{26}$/;
const NANO = /^[0-9]{1,18}$/;

const ceilDiv = (a, b) => (a + b - 1n) / b;
const big = (v) => BigInt(String(v));
const bare = (owner) => String(owner).replace(/^user:/, '');
/** The hold for a session's whole ttl at an hour's price. */
const holdNano = (ttlS, hour) => ceilDiv(BigInt(ttlS) * hour, 3600n);
/** "$0.10": an amount for people, rounded up to the cent. */
const usd = (nano) => `$${(Number(ceilDiv(nano, 10_000_000n)) / 100).toFixed(2)}`;
/** What a person reads when a priced desktop cannot start now (GET /me/desk-hosts): such a desktop waits, never runs unpaid. */
const CLOSED = 'Desktops on OpenVibe\'s machines cannot be paid for right now, so none starts there. Your own machines still work.';
const UNREAD = 'OpenVibe could not read the price of a desktop on its machines just now, so none starts there yet. Try again shortly.';
const FROZEN = 'Paying at OpenVibe is paused just now, so no desktop starts on its machines until it resumes. Your own machines still work.';
/** A price a person may approve: integer nano-USD an hour. */
const validHour = (v) => typeof v === 'string' && NANO.test(v);

/** billing.credit-hold-settle-request@1 for `ms` of desk time at `hour`, never above `cap`. */
function settleBody(sessionId, ms, hour, cap) {
    const units = BigInt(Math.max(0, Math.round(ms)));
    let charge = ceilDiv(units * hour, HOUR_MS);
    if (charge > cap) charge = cap;
    let rate = (hour * 1_000_000n) / HOUR_MS;   // nano-USD per million ms, rounded down
    let part = ceilDiv(units * rate, 1_000_000n);
    if (part > charge) { rate = 0n; part = 0n; }
    return {
        charge,
        body: {
            idempotency_key: `run-desktop-settle:${sessionId}`,
            usage: { input_tokens: Number(units), cached_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0 },
            retail: { version: RATE_VERSION, nano_usd_per_m: { input: String(rate), cached_read: '0', cache_write: '0', output: '0' }, per_request_nano_usd: String(charge - part) },
            supply_cost_nano_usd: '0', byok: false, attempts: [],
        },
    };
}

/** billing.credit-hold-create-request@1 for the quote written down on the row: the same request every time it is sent. */
function holdBody(row) {
    const subject = bare(row.owner);
    const hour = big(row.billing_hour_nano);
    const max = big(row.billing_hold_nano);
    const fingerprint = crypto.createHash('sha256').update([row.id, subject, hour, max, RATE_VERSION].join(':')).digest('hex');
    return { idempotency_key: `run-desktop:${row.id}`, subject: { type: 'user', id: subject }, max_nano_usd: String(max), rate_version: RATE_VERSION, request_fingerprint: fingerprint, service: 'run' };
}

function createDesktopBilling({ config, db, fetchImpl = globalThis.fetch, now = () => Date.now(), log = console }) {
    const { url, audience, timeoutMs, desktops: on } = config.billing;
    const { clientId, clientSecret } = config.oauth;
    const reachable = Boolean(url && clientSecret);
    const enabled = Boolean(on && reachable);
    const note = enabled ? `desktops on OpenVibe's machines are held and settled at Billing (${url})`
        : !on ? `desktop billing is off (RUN_DESKTOP_BILLING)${reachable ? '; holds already taken are still kept and settled' : ''}`
            : 'desktop billing is on, but RUN_BILLING_URL or OV_OAUTH_CLIENT_SECRET is unset: no desktop starts on OpenVibe\'s machines';
    const tokens = reachable ? createServiceTokenClient({ tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId, clientSecret, audience, scope: { [audience]: CAPABILITIES }, fetch: fetchImpl, now }) : null;
    let lastWarning = null;
    const warn = (m) => { if (m !== lastWarning) log.warn(`[Run] desktop billing: ${m}`); lastWarning = m; };

    async function call(method, path, body) {
        let res;
        try {
            res = await fetchImpl(`${url}${path}`, { method, headers: { ...(await tokens.authHeaders({ audience })), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
                ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs) });
        } catch { const err = new Error('Billing could not be reached'); err.status = 503; err.code = 'billing.unreachable'; throw err; }
        let data = null;
        try { data = await res.json(); }
        catch {
            // A success whose body never arrived (cut off, or past the timeout) or is not JSON is no answer at all, not
            // Billing's answer: it is asked again with the same key, which gets Billing's one hold or receipt back.
            if (res.ok) { const err = new Error('Billing\'s reply did not arrive'); err.status = 503; err.code = 'billing.reply_lost'; throw err; }
        }
        if (res.status === 401) tokens.invalidate({ audience });
        if (!res.ok) { const err = new Error(`Billing answered ${res.status}`); err.status = res.status; err.code = (data && typeof data.code === 'string' ? data.code.slice(0, 80) : 'billing.error'); throw err; }
        return data;
    }
    /** Move a row's money on from one billing state to the next; false when another pass already moved it. */
    async function advance(id, from, fields, extra = '') {
        const cols = Object.keys(fields);
        const args = [id, ...cols.map((c) => fields[c])];
        let cond;
        if (from === null) cond = 'billing_state IS NULL';
        else { args.push(Array.isArray(from) ? from : [from]); cond = `billing_state = ANY($${args.length}::text[])`; }
        return Boolean(await db.maybe(`UPDATE run_sessions SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1 AND ${cond}${extra} RETURNING id`, args));
    }
    const receipt = (doc) => JSON.stringify(doc == null ? null : doc);
    const leaseOf = (h) => { const t = Date.parse(h && h.lease_expires_at); return Number.isFinite(t) ? t : null; };
    const holdPath = (row, op) => `/internal/credits/holds/${encodeURIComponent(row.billing_hold_id)}/${op}`;
    const terminal = (e) => e.status === 404 || e.status === 409;
    async function retryLater(row, code) {
        const wait = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.min(20, Number(row.billing_attempts || 0)));
        await advance(row.id, ['quoted', 'held'], { billing_retry_at: now() + wait, billing_attempts: Number(row.billing_attempts || 0) + 1 });
        warn(`session ${row.id}: Billing did not take it (${code}); tried again in ${Math.round(wait / 1000)} s`);
    }
    async function unresolved(row, why) {
        await advance(row.id, ['quoted', 'held'], { billing_state: 'unresolved', billing_settled_at: now(), billing_receipt: receipt(why) });
        log.warn(`[Run] desktop billing: session ${row.id} is unresolved at Billing (${why.code || why.reason}); kept for a person to look at`);
    }

    /**
     * Ask Billing for the hold the row's quote describes. → { held } | { refused } | { free } | { mismatch, recorded }
     * | { failed: code }. A receipt that is not a full hold for the quote never lets the desk be leased; if it names a
     * hold, that hold is written down so it is given back.
     */
    async function createHold(row) {
        let h;
        try { h = await call('POST', '/internal/credits/holds', holdBody(row)); }
        catch (e) {
            if (e.status === 402) { await advance(row.id, 'quoted', { billing_state: 'refused', billing_settled_at: now(), billing_charged_nano: '0', billing_receipt: receipt({ code: e.code }) }); return { refused: true }; }
            if (e.code === 'billing.not_enabled') { await advance(row.id, 'quoted', { billing_state: 'free', billing_settled_at: now(), billing_charged_nano: '0', billing_receipt: receipt({ code: e.code }) }); return { free: true }; }
            warn(`the hold was not taken (${e.code}); the desktop waits`);
            return { failed: e.code };
        }
        const until = leaseOf(h);
        if (!contracts.validate('billing.credit-hold-create-result@1', h).valid || h.held_nano_usd !== String(row.billing_hold_nano) || until == null) {
            const recorded = Boolean(h && typeof h.hold_id === 'string' && HOLD_ID.test(h.hold_id))
                && await advance(row.id, 'quoted', { billing_state: 'held', billing_hold_id: h.hold_id, billing_lease_until: 0, billing_receipt: receipt(h) });
            warn(`session ${row.id}: Billing's hold did not match the quote; the desktop does not start`);
            return { mismatch: true, recorded, answer: h };
        }
        // A hold asked again after a failure starts its settle's own retries afresh.
        await advance(row.id, 'quoted', { billing_state: 'held', billing_hold_id: h.hold_id, billing_lease_until: until, billing_receipt: receipt(h), billing_retry_at: 0, billing_attempts: 0 });
        return { held: true };
    }

    /** Extend a hold's lease by 0. → { ok } | { terminal } | { failed }. */
    async function extend(row) {
        try {
            const until = leaseOf(await call('POST', holdPath(row, 'extend'), { add_nano_usd: '0' }));
            if (until == null) return { failed: 'billing.lease_missing' };
            await db.maybe("UPDATE run_sessions SET billing_lease_until = $2 WHERE id = $1 AND billing_state = 'held' AND billing_hold_id = $3 RETURNING id", [row.id, until, row.billing_hold_id]);
            return { ok: true };
        } catch (e) { return terminal(e) ? { terminal: true, code: e.code } : { failed: e.code || 'billing.error' }; }
    }

    /** Give a hold back. → 0n, or null when it will be tried again. */
    async function release(row) {
        let answer;
        try { answer = await call('POST', holdPath(row, 'release'), {}); }
        catch (e) {
            if (!terminal(e)) { await retryLater(row, e.code); return null; }
            answer = { code: e.code };   // Billing has already closed it: nothing of it is charged
        }
        await advance(row.id, 'held', { billing_state: 'released', billing_settled_at: now(), billing_charged_nano: '0', billing_receipt: receipt(answer) });
        return 0n;
    }

    /**
     * The person's hour price for a desktop on OpenVibe's machines, as Billing's price book has it now. Billing stores the
     * person's price-lock day the first time it is asked, so only a start (hold) asks first; a look (quote) asks only once
     * Run's own record shows Billing has stored it. → { hour: BigInt } | { free } (paying is not open to them yet)
     * | { failed: code }
     */
    async function priceOf(owner, then = 'the desktop waits') {
        let book;
        try { book = await call('GET', `/internal/credits/prices/${encodeURIComponent(bare(owner))}`); }
        catch (e) { if (e.code === 'billing.not_enabled') return { free: true }; warn(`the price was not read (${e.code}); ${then}`); return { failed: e.code || 'billing.error' }; }
        const price = ((book && Array.isArray(book.prices)) ? book.prices : []).find((p) => p && p.item === ITEM && p.kind === 'unit_price_nano' && p.unit === 'hour');
        if (!price || !NANO.test(String(price.value))) { warn(`Billing's price book has no ${ITEM}`); return { failed: 'billing.price_missing' }; }
        return { hour: big(price.value) };
    }

    /** Today's public computer.hour (GET /api/v1/prices), which stores nothing: the most an hour costs anyone. */
    async function publicHour() {
        let book;
        try { book = await call('GET', '/api/v1/prices'); }
        catch (e) { warn(`the public price book was not read (${e.code}); no priced desktop is offered`); return { failed: e.code || 'billing.error' }; }
        const price = ((book && Array.isArray(book.current)) ? book.current : []).find((p) => p && p.item === ITEM && p.kind === 'unit_price_nano' && p.unit === 'hour');
        if (!price || !NANO.test(String(price.value))) { warn(`Billing's public price book has no ${ITEM}`); return { failed: 'billing.price_missing' }; }
        return { hour: big(price.value) };
    }

    /**
     * What a desktop on OpenVibe's machines would ask of this person now, for GET /me/desk-hosts. Nothing is written,
     * at Billing either: the person's own price (GET /internal/credits/prices/<usr_…>) stores their price-lock day the
     * first time it is asked, so it is asked only when Run already holds a quote of theirs (billing_hour_nano on one
     * of their sessions: written only after Billing answered that read, so Billing has stored their day, and Run sends
     * no joined_at that could move it). Then the price is theirs, locked price included (exact). Before that, it is
     * today's public price (GET /api/v1/prices), the most it can be: a lock only lowers it (not exact). Billing's
     * freeze (GET /api/health) matters only to a price above 0: a free desktop takes no hold.
     * → { hour_nano, exact, open, detail }
     *   hour_nano  integer nano-USD an hour as a string, or null when the price could not be read
     *   exact      whether hour_nano is the person's own price at Billing, not the public bound
     *   open       whether a start there can go ahead now: false while Billing is frozen or unread and the price is
     *              above 0, or when the price itself was not read
     * Either way a start while paying is not open to the person yet is free: Billing says that only to a hold.
     */
    async function quote(owner) {
        if (!on) return { hour_nano: '0', exact: true, open: true, detail: null };
        if (!enabled) return { hour_nano: null, exact: false, open: false, detail: CLOSED };
        const known = Boolean(owner) && Boolean(await db.maybe('SELECT 1 AS one FROM run_sessions WHERE owner = $1 AND billing_hour_nano IS NOT NULL LIMIT 1', [owner]));
        const [health, p] = await Promise.all([
            call('GET', '/api/health').catch((e) => { warn(`Billing's freeze was not read (${e.code}); no priced desktop is offered`); return null; }),
            known ? priceOf(owner, 'no priced desktop is offered') : publicHour(),
        ]);
        if (p.failed) return { hour_nano: null, exact: false, open: false, detail: UNREAD };
        const hour = p.free ? 0n : p.hour;
        if (hour === 0n) return { hour_nano: '0', exact: true, open: true, detail: null };   // nobody pays less than nothing
        if (!health || typeof health.frozen !== 'boolean') {
            if (health) warn('Billing\'s health did not say whether it is frozen; no priced desktop is offered');
            return { hour_nano: String(hour), exact: known, open: false, detail: UNREAD };
        }
        if (health.frozen) return { hour_nano: String(hour), exact: known, open: false, detail: FROZEN };
        return { hour_nano: String(hour), exact: known, open: true, detail: null };
    }

    /** Before a desk on OpenVibe's machines is leased → { ok } | { wait } | { skip } (not approved) | { end: reason }. */
    async function hold(row) {
        if (!enabled) { warn(note); return { wait: true }; }
        let cur = await store.get(db, row.id);
        if (!cur || cur.state !== 'placing') return { wait: true };
        if (cur.billing_state === 'free') return { ok: true };
        if (cur.billing_state === 'held') {
            if (Number(cur.billing_lease_until || 0) - now() > RENEW_MS) return { ok: true };
            const k = await extend(cur);
            if (k.ok) return { ok: true };
            if (k.terminal) return { end: 'Its Billing hold closed before the desktop started; nothing was charged.' };
            return { wait: true };
        }
        if (cur.billing_state == null) {
            if (cur.billing_max_hour_nano == null) return { skip: true };
            const approved = big(cur.billing_max_hour_nano);
            const p = await priceOf(cur.owner);
            if (p.free) return { ok: true };
            if (p.failed) return { wait: true };
            const hour = p.hour;
            if (hour === 0n) return { ok: true };
            if (hour > approved) return { end: `A desktop on OpenVibe's machines now costs ${usd(hour)} an hour, more than the ${usd(approved)} you approved. Nothing was held or charged; approve the new price to start one.` };
            const max = holdNano(cur.ttl_s, hour);
            if (!await advance(cur.id, null, { billing_state: 'quoted', billing_hour_nano: String(hour), billing_hold_nano: String(max) }, " AND state = 'placing'")) return { wait: true };
            cur = await store.get(db, cur.id);
        }
        if (cur.billing_state !== 'quoted') return { wait: true };
        // A hold ask that failed (no answer, or Billing's answer not written down) waits its turn, like a settle: the
        // next ask is the very same request, and Stop meanwhile still asks once more and gives back what Billing holds.
        if (Number(cur.billing_retry_at || 0) > now()) return { wait: true };
        let r;
        try { r = await createHold(cur); }
        catch (e) { await retryLater(cur, e.code || 'run.hold_not_recorded').catch(() => {}); return { wait: true }; }
        if (r.failed) { await retryLater(cur, r.failed); return { wait: true }; }
        if (r.held || r.free) return { ok: true };
        if (r.refused) return { end: `Not enough Vibes for a desktop on OpenVibe's machines: it holds up to ${usd(big(cur.billing_hold_nano))} for ${Math.ceil(cur.ttl_s / 60)} minutes, and you pay only the minutes used.` };
        if (r.mismatch) return { end: 'Billing did not hold the amount quoted for this desktop, so it did not start; anything held is given back.' };
        return { wait: true };
    }

    /**
     * Its own lane: keep every open session's hold alive, give back the hold of a desk that runs on a machine that does
     * not charge, and stop (lapse(row, reason)) a starting or running desk whose hold is gone or about to go.
     */
    async function keepDue(lapse) {
        if (!reachable) return 0;
        // A desk that runs on OpenVibe's machines is first in the lane: its hold is the one money rides on. Holds of
        // desktops still waiting for a machine, and gives-back Billing could not take, keep their leases (an extend or
        // a release that failed moves nothing), so ordered by lease alone twenty of them would stay first on every tick
        // and a running desktop behind them would never be extended, nor stopped before its hold ran out. A give-back
        // Billing could not take waits its own turn (billing_retry_at), as a settle does.
        const t = now();
        const rows = await db.many(`SELECT id FROM run_sessions WHERE billing_state = 'held' AND state <> 'ended'
            AND CASE WHEN state = 'running' AND trust IS DISTINCT FROM 'first-party' THEN billing_retry_at <= $2 ELSE billing_lease_until <= $1 END
            ORDER BY CASE WHEN state = 'placing' THEN 2 WHEN trust = 'first-party' THEN 0 ELSE 1 END, billing_lease_until, id
            LIMIT ${DUE_PER_TICK}`, [t + RENEW_MS, t]);
        for (const { id } of rows) {
            try {
                const row = await store.get(db, id);
                if (!row || row.state === 'ended' || row.billing_state !== 'held') continue;
                if (row.state === 'running' && row.trust !== 'first-party') { if (Number(row.billing_retry_at || 0) <= now()) await release(row); continue; }
                const k = await extend(row);
                if (k.ok) continue;
                const left = Number(row.billing_lease_until || 0) - now();
                warn(`session ${id}: its hold was not extended (${k.code})`);
                if (row.state !== 'placing' && (k.terminal || left <= GUARD_MS)) {
                    await lapse(row, 'Its Billing hold could not be kept, so the desktop stopped before running unpaid. You pay only the minutes it ran.');
                } else if (row.state === 'placing' && k.terminal) {
                    // Placement ends it too once a machine has room (hold()); until then its lease stays the lane's
                    // earliest, and twenty such would keep every running desktop's hold from being extended.
                    await lapse(row, 'Its Billing hold closed before the desktop started; nothing was charged.');
                }
            } catch (e) { warn(`session ${id}: ${e.code || e.message}`); }
        }
        return rows.length;
    }

    /** After the session ended: settle the metered minutes, or give the hold back. → Billing's charge, or null. */
    async function settle(row) {
        if (!reachable || !row || row.state !== 'ended' || !['quoted', 'held'].includes(row.billing_state)) return null;
        let cur = row;
        if (cur.billing_state === 'quoted') {
            // Billing may hold this quote already (its reply was lost): ask once more with the same request, then give it back.
            const r = await createHold(cur);
            if (r.refused || r.free) return 0n;
            if (r.mismatch && !r.recorded) { await unresolved(cur, { reason: 'billing.hold_mismatch', answer: r.answer }); return null; }
            if (r.failed) { await retryLater(cur, r.failed); return null; }
            cur = await store.get(db, cur.id);
            if (!cur || cur.billing_state !== 'held') return null;
        }
        const ran = cur.started_at != null && cur.trust === 'first-party';
        if (!ran) return release(cur);
        const ms = Math.round(store.deskSeconds(cur, cur.ended_at) * 1000);
        const { charge, body } = settleBody(cur.id, ms, big(cur.billing_hour_nano), big(cur.billing_hold_nano));
        let answer;
        try { answer = await call('POST', holdPath(cur, 'settle'), body); }
        catch (e) {
            if (terminal(e)) { await unresolved(cur, { code: e.code, asked_nano_usd: String(charge), ms }); return null; }
            await retryLater(cur, e.code);
            return null;
        }
        const valid = contracts.validate('billing.credit-hold-settle-result@1', answer).valid;
        if (!valid || big(answer.charge_nano_usd) > charge) { await unresolved(cur, { reason: 'billing.receipt_invalid', asked_nano_usd: String(charge), ms, answer }); return null; }
        await advance(cur.id, 'held', { billing_state: 'settled', billing_settled_at: now(), billing_charged_nano: answer.charge_nano_usd,
            billing_shortfall_nano: answer.shortfall_nano_usd || '0', billing_receipt: receipt(answer) });
        return big(answer.charge_nano_usd);
    }

    /** Its own lane: the settles and releases whose turn it is, newest failures behind fresh ones. */
    async function settleDue() {
        if (!reachable) return 0;
        const rows = await db.many(`SELECT id FROM run_sessions WHERE state = 'ended' AND billing_state IN ('quoted', 'held') AND billing_retry_at <= $1
            ORDER BY billing_retry_at, ended_at, id LIMIT ${DUE_PER_TICK}`, [now()]);
        for (const { id } of rows) {
            try { await settle(await store.get(db, id)); } catch (e) { warn(`session ${id}: the settle will be tried again (${e.code || e.message})`); }
        }
        return rows.length;
    }

    return { on: Boolean(on), enabled, reachable, note, charged: (row, host) => Boolean(on) && row.kind === 'desktop' && host.trust === 'first-party', hold, quote, keepDue, settle, settleDue };
}

module.exports = { createDesktopBilling, settleBody, holdBody, holdNano, validHour, usd, RATE_VERSION, CAPABILITIES };
