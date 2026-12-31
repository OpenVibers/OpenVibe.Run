'use strict';
const crypto = require('crypto');
const { createStreamTickets } = require('../jobs/ticket');
const erasedSubjects = require('../jobs/erased-subjects');
const error = (status, message) => Object.assign(new Error(message), { status, code: 'run.profile.unavailable' });
const LIMIT = 47000;
const originKey = (value) => { try { const u = new URL(String(value)); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch { return null; } };
// The cookie/local core: all a host that cannot restore session storage safely is ever sent.
const core = (p) => ({ cookies: Array.isArray(p.cookies) ? p.cookies : [], origins: Array.isArray(p.origins) ? p.origins : [] });
// Whether a saved copy carries any session state (stores, or sites whose stores a save could not read).
const SESSION_FIELDS = ['session_origins', 'omitted_origins', 'pending_origins'];
const carriesSession = (p) => SESSION_FIELDS.some(f => Array.isArray(p[f]) && p[f].length);
// A person whose account was erased (server/jobs/erased-subjects.js): nothing of theirs is saved again, not by a save
// that read their session before the erasure, nor by a sign-out with a sign-in Run still takes.
const gone = () => Object.assign(new Error('the person these sign-ins are for has deleted their account'), { status: 403, code: 'run.session.account_deleted' });
function createProfiles({ config, db, now = Date.now, log = console }) {
    const tickets = createStreamTickets({ config, log, now });
    tickets.start();
    // Use Run's existing durable private key; no extra secret and no plaintext profile on disk.
    const key = !tickets.status().ephemeral && tickets.get() ? crypto.hkdfSync('sha256', tickets.get().export({ type: 'pkcs8', format: 'der' }), Buffer.from('run-actor-profiles-v1'), Buffer.from('browser-storage'), 32) : null;
    const aad = (owner, actor, part = null) => Buffer.from(JSON.stringify(part ? [owner, actor, part] : [owner, actor]));
    function sealWith(ad, value, limit = LIMIT) {
        if (!key) throw error(503, 'Saved sign-ins need Run’s durable signing key.');
        const bytes = Buffer.from(JSON.stringify(value));
        if (bytes.length > limit) throw error(422, 'Saved sign-ins exceed this computer’s limit.');
        const nonce = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
        cipher.setAAD(ad);
        return Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]).toString('base64');
    }
    function openWith(ad, text) {
        if (!key) throw error(503, 'Saved sign-ins need Run’s durable signing key.');
        const bytes = Buffer.from(text, 'base64'), decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
        decipher.setAAD(ad); decipher.setAuthTag(bytes.subarray(-16));
        return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString());
    }
    const seal = (owner, actor, value) => sealWith(aad(owner, actor), value);
    const open = (owner, actor, text) => (text ? openWith(aad(owner, actor), text) : { cookies: [], origins: [] });
    async function read(owner, actor) {
        const row = await db.maybe('SELECT sealed FROM run_actor_profiles WHERE owner=$1 AND actor_id=$2', [owner, actor]);
        return open(owner, actor, row && row.sealed);
    }
    // What one session's restore left unconfirmed (sealed beside the profile: the site names are private too).
    // `session_storage` is true only when a trusted, profile-capable host restored session storage; `origins` are
    // the sites the host reported omitted or pending. A save from that session keeps the last good copy for both.
    async function readHeld(owner, actor) {
        const row = await db.maybe('SELECT held FROM run_actor_profiles WHERE owner=$1 AND actor_id=$2', [owner, actor]);
        return row && row.held ? openWith(aad(owner, actor, 'held'), row.held) : null;
    }
    async function hold(owner, actor, session, { session_storage = false, origins = [] } = {}) {
        const held = { session, session_storage: Boolean(session_storage), origins: [...new Set(origins.map(originKey).filter(Boolean))].sort() };
        // Like write(): the restore that reports this answered after any earlier check, and this insert would
        // otherwise leave a row (the held site names) for an owner whose account was erased meanwhile.
        if (await erasedSubjects.erased(db, owner)) throw gone();
        await db.exec(`INSERT INTO run_actor_profiles(owner,actor_id,held,updated_at) VALUES($1,$2,$3,$4)
            ON CONFLICT(owner,actor_id) DO UPDATE SET held=EXCLUDED.held`, [owner, actor, sealWith(aad(owner, actor, 'held'), held, Infinity), now()]);
        return held;
    }
    // A save from a desk never erases what that desk was not given or did not confirm restoring: the last good
    // session storage stays unless a trusted, profile-capable host restored it and exported it back, and a site
    // the restore omitted or left pending keeps its saved rows.
    function merge(previous, value, held) {
        const out = { ...value };
        if (!held || held.session_storage !== true || !Array.isArray(value.session_origins)) {
            for (const field of SESSION_FIELDS) {
                if (Array.isArray(previous[field])) out[field] = previous[field];
                else delete out[field];
            }
        }
        const keep = new Set(held && Array.isArray(held.origins) ? held.origins : []);
        if (keep.size) for (const name of ['origins', 'session_origins']) {
            if (!Array.isArray(out[name]) || !Array.isArray(previous[name]) || out[name] === previous[name]) continue;
            const last = previous[name].filter(o => keep.has(originKey(o && o.origin)));
            const lastSites = new Set(last.map(o => originKey(o.origin)));
            out[name] = [...out[name].filter(o => !lastSites.has(originKey(o && o.origin))), ...last];
        }
        return out;
    }
    async function write(owner, actor, value, { session = null } = {}) {
        if (!value || !Array.isArray(value.cookies) || !Array.isArray(value.origins)) throw error(502, 'This computer could not save its sign-ins.');
        if (session) {
            const held = await readHeld(owner, actor);
            value = merge(await read(owner, actor), value, held && held.session === session ? held : null);
        }
        // One final budget on the final form (the browser measures the same way before exporting): session
        // storage — even an empty session field — and the omission/pending reports must not block the
        // cookie/local save. Empty session storage first, then drop the reports, then the session field itself;
        // only then let seal refuse a cookie/local core that cannot fit on its own. (The browser trims first;
        // this is the backstop for direct saves.)
        const over = () => Buffer.byteLength(JSON.stringify(value)) > LIMIT;
        let omittedSessionOrigins = 0;
        const dropped = [];
        if (over() && Array.isArray(value.session_origins) && value.session_origins.length) {
            omittedSessionOrigins = value.session_origins.filter(o => o && o.entries && o.entries.length).length;
            value = { ...value, session_origins: [] };
        }
        for (const field of ['omitted_origins', 'pending_origins', 'session_origins']) {
            if (!over() || !Object.hasOwn(value, field)) continue;
            const { [field]: _, ...rest } = value;
            value = rest;
            dropped.push(field);
        }
        // Read again right before the write: the answer it saves came from the machine after lock() looked.
        if (await erasedSubjects.erased(db, owner)) throw gone();
        await db.exec(`INSERT INTO run_actor_profiles(owner,actor_id,sealed,updated_at) VALUES($1,$2,$3,$4)
            ON CONFLICT(owner,actor_id) DO UPDATE SET sealed=EXCLUDED.sealed,updated_at=EXCLUDED.updated_at`, [owner, actor, seal(owner, actor, value), now()]);
        if (omittedSessionOrigins || dropped.length) log.warn(`[profiles] omitted session storage for ${omittedSessionOrigins} origin(s)${dropped.length ? ` and dropped ${dropped.join(', ')}` : ''}: saved sign-ins exceeded the size limit`);
        return { omitted_session_origins: omittedSessionOrigins, dropped_fields: dropped, omitted_origins_dropped: dropped.includes('omitted_origins') };
    }
    async function sites(owner, actor) {
        const p = await read(owner, actor);
        const originHost = (o) => { try { return new URL(o.origin).hostname; } catch { return ''; } };
        return [...new Set([...p.cookies.map(c => String(c.domain || '').replace(/^\./, '').toLowerCase()),
            ...p.origins.map(originHost),
            ...(Array.isArray(p.session_origins) ? p.session_origins.map(originHost) : [])].filter(Boolean))].sort();
    }
    async function forget(owner, actor, site) {
        const p = await read(owner, actor);
        // Signing out of a site signs out of its subdomains too (accounts.google.com when the person signs out of
        // google.com): a cookie or a storage origin on the site or under it goes — session storage included.
        const under = (host) => { const h = String(host || '').replace(/^\./, '').toLowerCase(); return h === site || h.endsWith(`.${site}`); };
        const kept = (origin) => { try { return !under(new URL(origin).hostname); } catch { return true; } };
        p.cookies = p.cookies.filter(c => !under(c.domain));
        p.origins = p.origins.filter(o => kept(o && o.origin));
        if (Array.isArray(p.session_origins)) p.session_origins = p.session_origins.filter(o => kept(o && o.origin));
        for (const field of ['omitted_origins', 'pending_origins']) if (Array.isArray(p[field])) p[field] = p[field].filter(kept);
        await write(owner, actor, p);
        const held = await readHeld(owner, actor);
        if (held && Array.isArray(held.origins) && held.origins.some(o => !kept(o))) await hold(owner, actor, held.session, { ...held, origins: held.origins.filter(kept) });
    }
    // The mark's lock is taken shared first and held until this transaction ends, the machine's answer included: an
    // erasure of the owner (server/account-data.js) waits for a save already under way and then removes what it wrote,
    // and one that runs first leaves its mark, so nothing, not even an empty row, is written for the owner after it.
    async function lock(owner, actor, fn) {
        return db.tx(async t => {
            if (await erasedSubjects.erased(t, owner)) throw gone();
            await t.exec('INSERT INTO run_actor_profiles(owner,actor_id,updated_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [owner, actor, now()]);
            await t.one('SELECT actor_id FROM run_actor_profiles WHERE owner=$1 AND actor_id=$2 FOR UPDATE', [owner, actor]);
            return fn(t);
        });
    }
    return { lock, enabled: Boolean(key), read, readHeld, write, hold, sites, forget, core, carriesSession, originKey };
}
module.exports = { createProfiles };
