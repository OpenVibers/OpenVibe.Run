'use strict';

/**
 * A desktop's money (plan 281, the decision of 12-07: a price shown is not yet Billing). A desktop on OpenVibe's own
 * machines (trust first-party) is held at OpenVibe.Billing against the person's own price before its desk is leased,
 * and settled for the desk time Run actually metered when it ends. Your own Link machines and community hosts are not
 * charged here, and the free allowance, cheaper offers and ranking are other decisions, not this one.
 *
 * Off unless RUN_DESKTOP_BILLING=1. On without RUN_BILLING_URL or OV_OAUTH_CLIENT_SECRET, no desktop starts on
 * OpenVibe's machines (it waits placing): nothing runs unpaid because a setting is missing.
 *
 *   createDesktopBilling({ config, db, fetchImpl, now, log }) → { on, enabled, note, charged(row, host), hold(row),
 *       renew(row), settle(row), settleDue() }
 *
 * PRICE. Billing's computer.hour for the person (GET /internal/credits/prices/<usr_…>: the lower of today's and the one
 * in force on their lock day), integer nano-USD an hour, kept with the session. A price of 0 is free: no hold.
 * HOLD. ceil(ttl_s × hour / 3600), the most the session can run; personal, service run, key run-desktop:<session>.
 * Billing's 402 ends the session with a plain reason. billing.not_enabled (paying is not open to this person yet): no
 * hold, free, as Pricing says today. Anything else: the session waits placing and asks again on the next tick.
 * RENEW. A hold lives for Billing's lease: while the desk runs, an extension of 0 keeps it when under 30 s remain.
 * SETTLE. The metered desk time (the same seconds as its usage readings) in milliseconds at the held price,
 * ceil(ms × hour / 3 600 000), never more than the hold. Sent the way OpenVibe.AI sends gpu-second@1: usage.input_tokens
 * carries the milliseconds, the per-request part the last nano. A session that never started on OpenVibe's machines is
 * released. A settle Billing cannot take now is tried again each tick (replay-safe key run-desktop-settle:<session>);
 * a hold Billing has already closed (409) is marked done with nothing charged.
 */
const crypto = require('crypto');
const { createServiceTokenClient } = require('openvibe-sdk/auth');
const store = require('./store');

const CAPABILITIES = ['billing.credit.hold.create', 'billing.credit.hold.extend', 'billing.credit.hold.settle', 'billing.credit.hold.release'];
const RATE_VERSION = 'computer-second@1';
const ITEM = 'computer.hour';
const RENEW_MS = 30_000;
const HOUR_MS = 3_600_000n;
const DUE_PER_TICK = 20;

const ceilDiv = (a, b) => (a + b - 1n) / b;
const big = (v) => BigInt(String(v));
/** The hold for a session's whole ttl at an hour's price. */
const holdNano = (ttlS, hour) => ceilDiv(BigInt(ttlS) * hour, 3600n);
/** "$0.10": an amount for people, rounded up to the cent. */
const usd = (nano) => `$${(Number(ceilDiv(nano, 10_000_000n)) / 100).toFixed(2)}`;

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

function createDesktopBilling({ config, db, fetchImpl = globalThis.fetch, now = () => Date.now(), log = console }) {
    const { url, audience, timeoutMs, desktops: on } = config.billing;
    const { clientId, clientSecret } = config.oauth;
    const enabled = Boolean(on && url && clientSecret);
    const note = enabled ? `desktops on OpenVibe's machines are held and settled at Billing (${url})`
        : !on ? 'desktop billing is off (RUN_DESKTOP_BILLING)'
            : 'desktop billing is on, but RUN_BILLING_URL or OV_OAUTH_CLIENT_SECRET is unset: no desktop starts on OpenVibe\'s machines';
    const tokens = enabled ? createServiceTokenClient({ tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId, clientSecret, audience, scope: { [audience]: CAPABILITIES }, fetch: fetchImpl, now }) : null;
    let lastWarning = null;
    const warn = (m) => { if (m !== lastWarning) log.warn(`[Run] desktop billing: ${m}`); lastWarning = m; };

    async function call(method, path, body) {
        let res;
        try {
            res = await fetchImpl(`${url}${path}`, { method, headers: { ...(await tokens.authHeaders({ audience })), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
                ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutMs) });
        } catch (e) { const err = new Error('Billing could not be reached'); err.status = 503; err.code = 'billing.unreachable'; throw err; }
        const data = await res.json().catch(() => null);
        if (res.status === 401) tokens.invalidate({ audience });
        if (!res.ok) { const err = new Error(`Billing answered ${res.status}`); err.status = res.status; err.code = (data && data.code) || 'billing.error'; throw err; }
        return data || {};
    }
    const mark = (id, fields) => {
        const cols = Object.keys(fields);
        return db.exec(`UPDATE run_sessions SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...cols.map((c) => fields[c])]);
    };
    const leaseOf = (h) => { const t = Date.parse(h && h.lease_expires_at); return Number.isFinite(t) ? t : now(); };
    const holdPath = (row, op) => `/internal/credits/holds/${encodeURIComponent(row.billing_hold_id)}/${op}`;

    /** Before a desk on OpenVibe's machines is leased → { ok } | { wait } (ask again next tick) | { end: reason }. */
    async function hold(row) {
        if (row.billing_hold_id) return { ok: true };
        if (!enabled) { warn(note); return { wait: true }; }
        const subject = String(row.owner).replace(/^user:/, '');
        let max = null;
        try {
            const book = await call('GET', `/internal/credits/prices/${encodeURIComponent(subject)}`);
            const price = (book.prices || []).find((p) => p && p.item === ITEM && p.kind === 'unit_price_nano' && p.unit === 'hour');
            if (!price || !/^[0-9]{1,18}$/.test(String(price.value))) { warn(`Billing's price book has no ${ITEM}`); return { wait: true }; }
            const hour = big(price.value);
            if (hour === 0n) return { ok: true };
            max = holdNano(row.ttl_s, hour);
            const fingerprint = crypto.createHash('sha256').update([row.id, subject, hour, max, RATE_VERSION].join(':')).digest('hex');
            const h = await call('POST', '/internal/credits/holds', { idempotency_key: `run-desktop:${row.id}`, subject: { type: 'user', id: subject },
                max_nano_usd: String(max), rate_version: RATE_VERSION, request_fingerprint: fingerprint, service: 'run' });
            if (!h.hold_id) { warn('Billing answered a hold without an id'); return { wait: true }; }
            await mark(row.id, { billing_hold_id: String(h.hold_id), billing_hour_nano: String(hour), billing_hold_nano: String(max), billing_lease_until: leaseOf(h) });
            return { ok: true };
        } catch (e) {
            if (e.code === 'billing.not_enabled') return { ok: true };
            if (e.status === 402) return { end: max == null ? 'Not enough Vibes for a desktop on OpenVibe\'s machines.' : `Not enough Vibes for a desktop on OpenVibe's machines: it holds up to ${usd(max)} for ${Math.ceil(row.ttl_s / 60)} minutes, and you pay only the minutes used.` };
            warn(`the hold was not taken (${e.code}); the desktop waits`);
            return { wait: true };
        }
    }

    /** While the desk runs: keep the hold's lease alive. */
    async function renew(row) {
        if (!enabled || !row.billing_hold_id || Number(row.billing_lease_until || 0) - now() > RENEW_MS) return;
        try { await mark(row.id, { billing_lease_until: leaseOf(await call('POST', holdPath(row, 'extend'), { add_nano_usd: '0' })) }); }
        catch (e) { warn(`a hold was not renewed (${e.code})`); }
    }

    /** After the session ended: charge the metered minutes, or give the hold back. → the nano-USD asked, or null. */
    async function settle(row) {
        if (!row || !row.billing_hold_id || row.billing_settled_at != null || row.state !== 'ended' || !enabled) return null;
        const ran = row.started_at != null && row.trust === 'first-party';
        try {
            if (!ran) {
                await call('POST', holdPath(row, 'release'), {});
                await mark(row.id, { billing_settled_at: now(), billing_charged_nano: '0' });
                return 0n;
            }
            const ms = Math.round(store.deskSeconds(row, row.ended_at) * 1000);
            const { charge, body } = settleBody(row.id, ms, big(row.billing_hour_nano), big(row.billing_hold_nano));
            await call('POST', holdPath(row, 'settle'), body);
            await mark(row.id, { billing_settled_at: now(), billing_charged_nano: String(charge) });
            return charge;
        } catch (e) {
            if (e.status === 409 && e.code === 'billing.hold_terminal') {
                warn(`session ${row.id}: its hold had already closed, nothing was charged`);
                await mark(row.id, { billing_settled_at: now() });
                return null;
            }
            warn(`a settle will be tried again (${e.code})`);
            return null;
        }
    }

    /** Settles Billing could not take before: a bounded page each tick. */
    async function settleDue() {
        if (!enabled) return 0;
        const rows = await db.many(`SELECT id FROM run_sessions WHERE state = 'ended' AND billing_hold_id IS NOT NULL AND billing_settled_at IS NULL
            ORDER BY ended_at, id LIMIT ${DUE_PER_TICK}`);
        for (const { id } of rows) await settle(await store.get(db, id));
        return rows.length;
    }

    return { on: Boolean(on), enabled, note, charged: (row, host) => Boolean(on) && row.kind === 'desktop' && host.trust === 'first-party', hold, renew, settle, settleDue };
}

module.exports = { createDesktopBilling, settleBody, holdNano, RATE_VERSION, CAPABILITIES };
