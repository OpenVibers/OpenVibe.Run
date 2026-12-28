'use strict';
// What a saved Actor profile holds, and how a computer's export is merged into it.
//
// Run speaks to a desk's browser through Link's profile_export / profile_import commands. That wire carries cookies
// and site storage (localStorage) only. Tab data (sessionStorage) is not part of it: current Link keeps tab data on
// its owner-only local snapshot lane, never exports it to Run and refuses an import that carries it. So Run never
// takes tab data from an export and never sends it to a computer. A saved copy that already holds tab data (written
// before that boundary) keeps it; its sites are listed so the owner can sign out of them, and it is reported as kept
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

// The export as Run accepts it, or null when it is missing, malformed or contradicts the wire: then nothing is written.
// Tab data is never on this wire, so an export that carries some (or a session_origins that is not a list) says
// something Run cannot keep or check; it is refused rather than saved as if it were complete.
function readExport(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (Object.keys(data).some(k => !EXPORT_FIELDS.has(k))) return null;
    if (data.session_origins !== undefined && !(Array.isArray(data.session_origins) && data.session_origins.length === 0)) return null;
    if (!Array.isArray(data.cookies) || data.cookies.length > MAX_COOKIES || !data.cookies.every(cookieOk) || !storageOk(data.origins)) return null;
    const omitted = originList(data.omitted_origins), pending = originList(data.pending_origins);
    if (!omitted || !pending) return null;
    // An origin both returned and named as not returned contradicts itself: neither its returned value nor the earlier
    // saved one can be trusted to be the latest, so the export is refused before anything is written.
    const returned = new Set(data.origins.map(r => originOf(r.origin)));
    if ([...omitted, ...pending].some(o => returned.has(o))) return null;
    return { cookies: data.cookies, origins: data.origins, partial: [...new Set([...omitted, ...pending])].sort() };
}

const group = (category, origins, extra = {}) => ({ category, sites: [...new Set(origins.map(hostOf).filter(Boolean))].sort(), ...extra });
const tabRows = (saved) => (saved && Array.isArray(saved.session_origins) ? saved.session_origins : []).filter(r => r && originOf(r.origin));

// The accepted export goes in whole; what is kept from the earlier copy is added only while the copy stays within the
// cap, and anything that does not fit is named in `dropped`, never lost silently.
function mergeExport(saved, exported) {
    const prior = new Map((saved && Array.isArray(saved.origins) ? saved.origins : []).map(r => [originOf(r && r.origin), r]));
    const profile = { cookies: exported.cookies, origins: [...exported.origins] };
    const kept = { storage: [], tabs: [] }, dropped = { storage: [], tabs: [] };
    for (const origin of exported.partial) {
        if (!prior.has(origin)) continue;
        const without = profile.origins.filter(r => originOf(r.origin) !== origin);
        const next = { ...profile, origins: [...without, prior.get(origin)] };
        if (size(next) <= LIMIT) { profile.origins = next.origins; kept.storage.push(origin); } else dropped.storage.push(origin);
    }
    for (const row of tabRows(saved)) {
        const next = { ...profile, session_origins: [...(profile.session_origins || []), row] };
        if (size(next) <= LIMIT) { profile.session_origins = next.session_origins; kept.tabs.push(row.origin); } else dropped.tabs.push(row.origin);
    }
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

// The part of a saved copy a computer is given: the copy as saved, without tab data. Everything else goes as it was,
// so a copy saved before this module that names origins its computer did not return (omitted_origins /
// pending_origins) is still offered as incomplete, and Link still refuses to open it rather than open it as if whole.
const wireProfile = (saved) => { const { session_origins: _tabs, ...wire } = saved; return wire; };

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

module.exports = { LIMIT, SITE_STORAGE, TAB_DATA, readExport, mergeExport, retained, wireProfile, sitesOf, notes, notice };
