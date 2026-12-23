'use strict';

/**
 * The desk client: Run → OpenVibe.Bot for its sessions (contracts 0.223.0, capability bot.desk.session). Bot owns the
 * machines and their desks; Run asks it, as the session's person (X-OV-Subject), where a desk may go, leases one,
 * acts on it and ends it:
 *
 *   hosts(subject, kind?, { strict }?)          GET    /api/v1/desk-hosts[?kind=desktop]           → [{ machine_id, trust, … }]
 *   lease(machine, subject, body)               POST   /api/v1/machines/:id/desk-leases            → bot.desk-lease@1
 *   get(machine, desk, subject)                 GET    /api/v1/machines/:id/desk-leases/:desk      → the lease | null (404)
 *   act(machine, desk, subject, { id, kind, value })  POST …/desk-leases/:desk/commands           → bot.command-result@1 fields
 *   end(machine, desk, subject)                 DELETE /api/v1/machines/:id/desk-leases/:desk      → { ended, stopped } | null
 *
 * The token is Run's Network client-credentials token for audience openvibe.bot with scope bot.desk.session (a 401
 * drops it and the call is tried once more). Off without OV_OAUTH_CLIENT_SECRET: every call fails retryable and
 * sessions wait placing. A DeskError carries Bot's own code (409 bot.machine_busy, 404 bot.device_not_found …).
 */
const { createServiceTokenClient } = require('openvibe-sdk/auth');

const SCOPE = 'bot.desk.session';

class DeskError extends Error {
    constructor(status, code, detail, { retryable = false, uncertain = false } = {}) {
        super(detail || code);
        this.name = 'DeskError';
        this.status = status;
        this.code = code;
        this.detail = detail;
        this.retryable = retryable;
        this.uncertain = uncertain;
    }
}

// One entry of Bot's GET /api/v1/desk-hosts as Bot writes it (OpenVibe.Bot server/api/desk-leases.js): the fields the
// autoscaler weighs, each of its type, and a trust class Run knows. The machine id is Bot's device id as Bot checks it
// (MACHINE_RE there): an id of any other shape (" ", padded, empty) names no machine Run's inventory can match, so a
// free desk would be counted as none.
const TRUSTS = new Set(['user-owned', 'first-party', 'community']);
const MACHINE_ID = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const count = (v) => Number.isInteger(v) && v >= 0;
function hostEntry(h) {
    return Boolean(h) && typeof h === 'object' && !Array.isArray(h)
        && typeof h.machine_id === 'string' && MACHINE_ID.test(h.machine_id) && TRUSTS.has(h.trust)
        && typeof h.shared === 'boolean' && typeof h.online === 'boolean' && count(h.free)
        && (h.max_browser_desks === undefined || count(h.max_browser_desks))
        && (h.free_ram_mb === undefined || (Number.isFinite(h.free_ram_mb) && h.free_ram_mb >= 0));
}

function createDeskClient({ config, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
    const { botUrl, botAudience, timeoutMs } = config.dispatch;
    const { clientId, clientSecret } = config.oauth;
    const tokens = clientSecret
        ? createServiceTokenClient({ tokenUrl: `${config.network.internalUrl}/oauth/token`, clientId, clientSecret, audience: botAudience, scope: SCOPE, fetch: fetchImpl, now })
        : null;
    const enabled = Boolean(tokens && botUrl);
    const egress = require('./link-egress').createLinkEgress({ config, fetchImpl, now });
    const cloud = new Set();
    const assigned = new Map();
    const note = enabled ? `sessions lease desks on Bot: ${botUrl}, capability ${SCOPE}` : 'sessions are off: OV_OAUTH_CLIENT_SECRET is unset, so Run cannot mint its Bot token';

    async function call(method, path, subject, body, { dispatch, allocating = false, exactAbsence = false } = {}) {
        if (!enabled) throw new DeskError(503, 'run.session.disabled', note, { retryable: true });
        for (let attempt = 0; ; attempt++) {
            const headers = { Accept: 'application/json', 'X-OV-Subject': subject, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
            try { Object.assign(headers, await tokens.authHeaders()); }
            catch { throw new DeskError(503, 'run.session.no_token', 'Run could not mint its Bot token from Network', { retryable: true }); }
            const send = () => fetchImpl(`${botUrl}${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(Math.max(timeoutMs, 35000)) });
            // The fence is intentionally outside the network catch: a stale controller is a local
            // refusal, not an uncertain delivery. Re-run it after minting or refreshing the token.
            const sent = dispatch ? await dispatch(send) : null;
            let res;
            try { res = await (sent ? sent.response : send()); }
            catch (e) {
                const why = e && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'no answer in time' : 'unreachable';
                throw new DeskError(503, 'run.session.bot_unavailable', `Bot did not answer (${why})`, { retryable: true, uncertain: allocating });
            }
            if (res.status === 401 && attempt === 0) { tokens.invalidate(); continue; }
            const doc = await res.json().catch(() => null);
            if (res.ok) {
                if (allocating && (!doc || doc.session !== body.session || doc.desk !== body.desk)) {
                    throw new DeskError(502, 'run.session.bad_lease_reply', 'Bot did not confirm the requested desk', { retryable: true, uncertain: true });
                }
                return doc || {};
            }
            const code = doc && typeof doc.code === 'string' ? doc.code : null;
            const detail = doc && typeof doc.detail === 'string' ? doc.detail.slice(0, 300) : null;
            if (res.status === 404 && (!exactAbsence || code === 'bot.lease_not_found')) return null;
            throw new DeskError(res.status, code || 'run.session.bot_refused', detail || `Bot answered HTTP ${res.status}`, {
                retryable: res.status >= 500 || res.status === 429,
                uncertain: allocating && (code === 'bot.lease_conflict' || (res.status >= 500 && code !== 'bot.desk_failed')),
            });
        }
    }
    const m = (id) => encodeURIComponent(id);
    return {
        enabled,
        fencesDispatch: true,
        /** A rented machine's single-use join code (Bot #rentals, plan S12): for the compute owner, one per rental. → pairing or null */
        async rentalPairing(owner, rentalId) {
            const out = await call('POST', '/api/v1/rentals/pairings', owner, { rental_id: rentalId });
            return out && out.pairing && typeof out.pairing.code === 'string' ? out.pairing : null;
        },
        note,
        async hosts(subject, kind = 'browser', { strict = false } = {}) {
            // A whole desktop's hosts are only those that lend desktops (Bot, contracts 0.433.0).
            const out = await call('GET', kind === 'desktop' ? '/api/v1/desk-hosts?kind=desktop' : '/api/v1/desk-hosts', subject);
            // Bot always answers { hosts: [...] }. strict (the compute autoscaler, which rents when a person has no free
            // machine): a 404 or a reply without that list is a failed read, never "no machines"; placement keeps [].
            if (strict && !(out && Array.isArray(out.hosts))) {
                throw new DeskError(502, 'run.session.bad_hosts_reply', out ? 'Bot answered without a host list' : 'Bot answered HTTP 404 for desk hosts', { retryable: true });
            }
            // strict also reads every entry: one Run cannot read (no Bot machine id, an unknown trust, no free count) would be
            // counted as no usable machine and could pay for a rental, so the whole reply is a failed read instead.
            // Bot lists each machine once; a machine listed twice is two answers about one desk, so it is unreadable too.
            if (strict && (!out.hosts.every(hostEntry) || new Set(out.hosts.map((h) => h.machine_id)).size !== out.hosts.length)) {
                throw new DeskError(502, 'run.session.bad_hosts_reply', 'Bot answered a host entry Run cannot read', { retryable: true });
            }
            const hosts = out && Array.isArray(out.hosts) ? out.hosts : [];
            // sandboxed (Bot, 12-13): the person's own machine that is also a desk host for others runs every desk in a sandbox
            // whose browser needs Network's egress plan, so it is prepared there too (the owner's ov-node-01 drew no frame).
            for (const h of hosts) { if (h.shared || h.trust !== 'user-owned' || h.sandboxed === true) cloud.add(h.machine_id); }
            return hosts;
        },
        async lease(machine, subject, body, { dispatch } = {}) {
            // Only canonical Run sessions enter the per-session Link path. Bot remains the validator for other lease requests.
            // A desktop has no browser to route through the person's own computer: no egress route for it.
            if (body.kind !== 'desktop' && cloud.has(machine) && /^ses_[0-9A-HJKMNP-TV-Z]{26}$/.test(body.session || '')) {
                await egress.prepare(machine, subject, body);
                assigned.set(`${machine}:${body.desk}`, body.session);
            }
            try {
                const got = await call('POST', `/api/v1/machines/${m(machine)}/desk-leases`, subject, body, { dispatch, allocating: true });
                if (got && got.machine_id !== machine) throw new DeskError(502, 'run.session.bad_lease_reply', 'Bot did not confirm the requested machine', { retryable: true, uncertain: true });
                if (!got && assigned.delete(`${machine}:${body.desk}`)) await egress.end(body.session).catch(() => {});
                return got;
            } catch (e) {
                if (!e.uncertain && assigned.has(`${machine}:${body.desk}`)) {
                    assigned.delete(`${machine}:${body.desk}`);
                    await egress.end(body.session).catch(() => {});
                }
                throw e;
            }
        },
        async get(machine, desk, subject, { exactAbsence = false } = {}) {
            const lease = await call('GET', `/api/v1/machines/${m(machine)}/desk-leases/${m(desk)}`, subject, undefined, { exactAbsence });
            if (lease && (lease.shared || cloud.has(machine) || assigned.has(`${machine}:${desk}`))) {
                assigned.set(`${machine}:${desk}`, lease.session);
                await egress.renew(lease.session);
            }
            return lease;
        },
        act: (machine, desk, subject, cmd, options) => call('POST', `/api/v1/machines/${m(machine)}/desk-leases/${m(desk)}/commands`, subject, cmd, options),
        async end(machine, desk, subject, { exactAbsence = false, expectedSession } = {}) {
            const key = `${machine}:${desk}`;
            const path = `/api/v1/machines/${m(machine)}/desk-leases/${m(desk)}`;
            let session = assigned.get(key);
            if (expectedSession || !session) {
                const lease = await call('GET', path, subject, undefined, { exactAbsence });
                if (lease && expectedSession && lease.session !== expectedSession) {
                    throw new DeskError(409, 'run.session.other_lease', 'Bot reports another session on that desk');
                }
                if (lease?.shared) session = lease.session;
            }
            // Ending the desk must still reach Bot if Network is briefly unavailable. The credential also
            // expires within two minutes without renewal, and Link rechecks live streams every five seconds.
            if (session) await egress.end(session).catch(() => {});
            assigned.delete(key);
            return call('DELETE', path, subject, undefined, { exactAbsence });
        },
        status: () => ({ enabled, note, bot_url: botUrl, capability: SCOPE }),
    };
}

module.exports = { createDeskClient, DeskError, SCOPE };
