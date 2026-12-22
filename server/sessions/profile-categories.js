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
const cookieOk = (c) => Boolean(c) && typeof c === 'object' && !Array.isArray(c) && str(c.name) && str(c.value) && str(c.domain) && c.domain.trim() !== '';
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

// The export as Run accepts it, or null when it is missing or malformed: then nothing is written.
function readExport(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (!Array.isArray(data.cookies) || !data.cookies.every(cookieOk) || !storageOk(data.origins)) return null;
    const omitted = originList(data.omitted_origins), pending = originList(data.pending_origins);
    if (!omitted || !pending) return null;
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

// The part of a saved copy a computer is given: Link's wire profile, never tab data.
const wireProfile = (saved) => ({ cookies: saved.cookies, origins: saved.origins });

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

function notice(r) {
    if (!r) return null;
    const list = (g) => g.sites.join(', ');
    const parts = [];
    for (const g of r.dropped) parts.push(`The saved copy is full, so the earlier ${g.category} for ${list(g)} could not be kept.`);
    for (const g of r.kept) parts.push(g.category === TAB_DATA
        ? `Tab data saved earlier for ${list(g)} is kept but not restored on this computer; sign out of the site to remove it.`
        : `This computer did not return the site storage for ${list(g)}, so the earlier saved copy is kept.`);
    return parts.length ? parts.join(' ') : null;
}

module.exports = { LIMIT, SITE_STORAGE, TAB_DATA, readExport, mergeExport, retained, wireProfile, sitesOf, notes, notice };
