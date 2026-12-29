'use strict';
// What a saved Actor profile holds, and how a computer's export is merged into it.
//
// Run speaks to a desk's browser through Link's profile_export / profile_import commands. Tab data (sessionStorage,
// `session_origins`) goes only to a trusted, profile-capable host and is taken back only from the session whose
// restore it confirmed (service.js restoreProfile, profiles.js hold/merge); every other computer gets the cookie/site
// storage core, and what it exports as tab data is not saved. A saved copy's tab data that this computer was not
// trusted with stays as it was; its sites are listed so the owner can sign out of them, and it is reported as kept
// but not restored.
//
// An export is accepted only when it is complete and well formed. A missing or malformed export changes nothing. A
// partial export (Link names the origins it could not read in omitted_origins / pending_origins) keeps the earlier
// saved storage of those origins. An empty, complete export is a real "nothing saved" and clears the copy.
const LIMIT = 47000; // the sealed copy's cap (profiles.js), also Link's PROFILE_MAX_BYTES
const SITE_STORAGE = 'site storage', TAB_DATA = 'tab data';

const str = (v) => typeof v === 'string';
const size = (v) => Buffer.byteLength(JSON.stringify(v));
function originOf(value) {
    if (!str(value)) return null;
    try {
        const u = new URL(value);
        if (!['http:', 'https:'].includes(u.protocol) || !u.hostname || u.username || u.password || u.search || u.hash || u.pathname !== '/') return null;
        return u.origin;
    } catch { return null; }
}
const hostOf = (origin) => { try { return new URL(origin).hostname; } catch { return ''; } };
const entriesOk = (e) => Array.isArray(e) && e.every(p => Array.isArray(p) && p.length === 2 && str(p[0]) && str(p[1]));
// A cookie as Link's _profile_cookies takes it back on import. A cookie Link would refuse would make every later open
// of the saved copy fail, so it is refused here, before it can replace anything.
const MAX_COOKIES = 3000;
const COOKIE_ENUMS = { sameSite: ['Strict', 'Lax', 'None'], priority: ['Low', 'Medium', 'High'], sourceScheme: ['Unset', 'NonSecure', 'Secure'] };
function cookieOk(c) {
    if (!c || typeof c !== 'object' || Array.isArray(c) || !str(c.name) || !str(c.value) || !str(c.domain) || c.domain.trim() === '') return false;
    if (c.partitionKeyOpaque !== undefined && c.partitionKeyOpaque !== false) return false;
    if (c.path !== undefined && !str(c.path)) return false;
    if (['secure', 'httpOnly'].some(k => c[k] !== undefined && typeof c[k] !== 'boolean')) return false;
    if (Object.entries(COOKIE_ENUMS).some(([k, values]) => c[k] !== undefined && !values.includes(c[k]))) return false;
    if (c.sourcePort !== undefined && !(Number.isInteger(c.sourcePort) && (c.sourcePort === -1 || (c.sourcePort >= 1 && c.sourcePort <= 65535)))) return false;
    if (c.partitionKey !== undefined) {
        const k = c.partitionKey;
        if (!k || typeof k !== 'object' || Array.isArray(k) || !str(k.topLevelSite) || !k.topLevelSite || typeof k.hasCrossSiteAncestor !== 'boolean') return false;
    }
    return true;
}
function storageOk(rows) {
    if (!Array.isArray(rows)) return false;
    const seen = new Set();
    for (const row of rows) {
        const origin = row && typeof row === 'object' ? originOf(row.origin) : null;
        if (!origin || seen.has(origin) || !entriesOk(row.entries)) return false;
        seen.add(origin);
    }
    return true;
}
function originList(value) {
    if (value === undefined) return [];
    if (!Array.isArray(value)) return null;
    const out = value.map(originOf);
    return out.every(Boolean) ? out : null;
}

// What Link's profile_export may answer. Anything else is not understood, so it is not trusted to be complete.
const EXPORT_FIELDS = new Set(['cookies', 'origins', 'omitted_origins', 'pending_origins', 'session_origins']);

// The export as Run accepts it, or null when it is missing or malformed: then nothing is written. `takesSession`: this
// computer's session was given the saved tab data and confirmed restoring it, so the tab data it exports is the latest
// (and its omitted/pending report may name an origin whose other store it did return). From any other computer the
// tab data it exports is not taken, and an origin both returned and named as not returned contradicts itself: neither
// its returned value nor the earlier saved one can be trusted to be the latest, so the export is refused.
function readExport(data, { takesSession = false } = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (Object.keys(data).some(k => !EXPORT_FIELDS.has(k))) return null;
    if (data.session_origins !== undefined && !storageOk(data.session_origins)) return null;
    if (!Array.isArray(data.cookies) || data.cookies.length > MAX_COOKIES || !data.cookies.every(cookieOk) || !storageOk(data.origins)) return null;
    const omitted = originList(data.omitted_origins), pending = originList(data.pending_origins);
    if (!omitted || !pending) return null;
    const returned = new Set(data.origins.map(r => originOf(r.origin)));
    if (!takesSession && [...omitted, ...pending].some(o => returned.has(o))) return null;
    const partial = [...new Set([...omitted, ...pending])].sort();
    if (!takesSession || !Array.isArray(data.session_origins)) return { cookies: data.cookies, origins: data.origins, partial };
    const session = { session_origins: data.session_origins };
    for (const field of ['omitted_origins', 'pending_origins']) if (data[field] !== undefined) session[field] = data[field];
    return { cookies: data.cookies, origins: data.origins, partial, session };
}

const group = (category, origins, extra = {}) => ({ category, sites: [...new Set(origins.map(hostOf).filter(Boolean))].sort(), ...extra });
const tabRows = (saved) => (saved && Array.isArray(saved.session_origins) ? saved.session_origins : []).filter(r => r && originOf(r.origin));

// The fields of a saved copy that record session state (profiles.js SESSION_FIELDS).
const SESSION_FIELDS = ['session_origins', 'omitted_origins', 'pending_origins'];
const hasEntries = (row) => Array.isArray(row.entries) && row.entries.length > 0;

// The accepted export goes in whole; earlier site storage of an origin it did not return is added only while the copy
// stays within the cap. Tab data follows profiles.write's rule: taken from the export when `exported.session` (then the
// earlier tab data of an origin it did not return is kept), otherwise the saved session state stays whole; and when the
// copy would exceed the cap, profiles.write empties the tab data so the cookie/site storage save still goes in. What
// that or the cap gives up of the earlier copy is named in `dropped`, never lost silently.
function mergeExport(saved, exported) {
    const prior = new Map((saved && Array.isArray(saved.origins) ? saved.origins : []).map(r => [originOf(r && r.origin), r]));
    const profile = { cookies: exported.cookies, origins: [...exported.origins] };
    const kept = { storage: [], tabs: [] }, dropped = { storage: [], tabs: [] };
    const returned = new Set(exported.origins.map(r => originOf(r.origin)));
    for (const origin of exported.partial) {
        if (!prior.has(origin) || returned.has(origin)) continue;
        const next = { ...profile, origins: [...profile.origins, prior.get(origin)] };
        if (size(next) <= LIMIT) { profile.origins = next.origins; kept.storage.push(origin); } else dropped.storage.push(origin);
    }
    let earlierTabs = [];
    if (exported.session) {
        Object.assign(profile, exported.session, { session_origins: [...exported.session.session_origins] });
        const tabsReturned = new Set(profile.session_origins.map(r => originOf(r.origin)));
        const priorTabs = new Map(tabRows(saved).map(r => [originOf(r.origin), r]));
        for (const origin of exported.partial) {
            if (!priorTabs.has(origin) || tabsReturned.has(origin)) continue;
            profile.session_origins.push(priorTabs.get(origin));
            earlierTabs.push(priorTabs.get(origin));
        }
    } else {
        for (const field of SESSION_FIELDS) if (saved && Array.isArray(saved[field])) profile[field] = saved[field];
        earlierTabs = tabRows(saved);
    }
    if (size(profile) > LIMIT && Array.isArray(profile.session_origins) && profile.session_origins.length) {
        dropped.tabs.push(...earlierTabs.filter(hasEntries).map(r => r.origin));
        earlierTabs = [];
    }
    kept.tabs.push(...earlierTabs.map(r => r.origin));
    return { profile, report: report(exported.partial.length === 0, kept, dropped) };
}

function report(exportComplete, kept, dropped) {
    const groups = (bag, extra) => [
        ...(bag.storage.length ? [group(SITE_STORAGE, bag.storage)] : []),
        ...(bag.tabs.length ? [group(TAB_DATA, bag.tabs, extra)] : []),
    ];
    const k = groups(kept, { restored: false }), d = groups(dropped, {});
    return { complete: exportComplete && d.length === 0, kept: k, dropped: d };
}

// What a saved copy keeps that no computer restores, when nothing was just saved.
const retained = (saved) => report(true, { storage: [], tabs: tabRows(saved).map(r => r.origin) }, { storage: [], tabs: [] });

// Every site a saved copy holds something for, tab data included, so each can be seen and signed out of.
function sitesOf(p) {
    return [...new Set([
        ...p.cookies.map(c => String(c.domain || '').replace(/^\./, '').toLowerCase()),
        ...p.origins.map(o => hostOf(o && o.origin)),
        ...tabRows(p).map(o => hostOf(o.origin)),
    ].filter(Boolean))].sort();
}

// The fields an answer adds: only what is not empty.
const notes = (r) => ({ ...(r && r.kept.length ? { kept: r.kept } : {}), ...(r && r.dropped.length ? { dropped: r.dropped } : {}) });

// The end detail is kept in plain text with the session and goes out in its ended event, so it names categories only:
// which sites a saved copy holds stays in the sealed copy and the owner's own sites answer, and leaves with a sign-out.
function notice(r) {
    if (!r) return null;
    const parts = [];
    for (const g of r.dropped) parts.push(`The saved copy is full, so some earlier ${g.category} could not be kept.`);
    for (const g of r.kept) parts.push(g.category === TAB_DATA
        ? 'Tab data saved earlier is kept but not restored on this computer; sign out of its site to remove it.'
        : 'This computer did not return some site storage, so the earlier saved copy of it is kept.');
    return parts.length ? parts.join(' ') : null;
}

module.exports = { LIMIT, SITE_STORAGE, TAB_DATA, readExport, mergeExport, retained, sitesOf, notes, notice };
