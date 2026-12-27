'use strict';

/**
 * A contributor's explicit offer of their own machines to other people's work (plan new 339).
 *
 * Nothing is offered until the person saves terms with `enabled: true`; there is no row by default and no
 * production setting changes. The person chooses, in one document:
 *
 *   machines      the host scope: dev_… machine ids (never "all machines")
 *   kinds         what may run there: browser, desktop, code, linux, function or ai
 *   models        models offered when `ai` is among the kinds
 *   hours         UTC availability windows [{ start, end }], non-overlapping, 0 ≤ start < end ≤ 24
 *   concurrency   most requests/desks at once (1..64)
 *   price         0 credits = volunteer, or the contributor's rate per hour/million tokens
 *   audience      who may use it: everyone, followers, or a named group
 *   verification  opt-in safe checks: known-answer canaries and spot re-runs
 *
 * Saving terms records the person's choices only: it does not publish an offer, place any request or move
 * credits; placement and earnings are separate slices. An enabled offer names only the person's own machines.
 * An invalid document is refused 422 run.contributor.invalid and leaves the previous terms untouched.
 */
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const MACHINE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const KINDS = new Set(['browser', 'desktop', 'code', 'linux', 'function', 'ai']);
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
const GROUP = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
const AUDIENCES = new Set(['everyone', 'followers', 'group']);
const PRICE_PER = new Set(['hour', 'million_tokens']);
const FIELDS = new Set(['enabled', 'machines', 'kinds', 'models', 'hours', 'concurrency', 'price', 'audience', 'group', 'verification']);
const READ_ONLY = new Set(['updated_at', 'explain']);
const EXPLAIN = 'Offering your machine to other people\'s work is off by default and starts only after you save '
    + 'explicit terms: host scope, kinds, models, UTC hours, concurrency, price, audience and opt-in safe '
    + 'verification. Saving these chooses terms only; it does not publish an offer, place requests or move credits.';

const invalid = (detail) => {
    const e = new Error(detail);
    e.status = 422;
    e.code = 'run.contributor.invalid';
    return e;
};

function defaults() {
    return {
        enabled: false,
        machines: [],
        kinds: [],
        models: [],
        hours: [],
        concurrency: 1,
        price: { per: 'hour', credits: 0 },
        audience: 'group',
        group: null,
        verification: { canaries: false, spot_reruns: false },
    };
}

function list(value, label, { max = 32, pattern = null, allowed = null } = {}) {
    if (!Array.isArray(value)) throw invalid(`${label} must be an array`);
    if (value.length > max) throw invalid(`${label} may list at most ${max} entries`);
    const out = [];
    for (const raw of value) {
        if (typeof raw !== 'string' || !raw.trim()) throw invalid(`${label} entries must be non-empty strings`);
        const v = raw.trim();
        if (pattern && !pattern.test(v)) throw invalid(`${label} entry ${v.slice(0, 80)} is not valid`);
        if (allowed && !allowed.has(v)) throw invalid(`${label} entry ${v.slice(0, 80)} is not one of ${[...allowed].join(', ')}`);
        if (out.includes(v)) throw invalid(`${label} entry ${v} is repeated`);
        out.push(v);
    }
    return out.sort();
}

function int(value, label, min, max) {
    if (!Number.isInteger(value) || value < min || value > max) throw invalid(`${label} must be a whole number from ${min} to ${max}`);
    return value;
}

function normalize(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid('the body must be a JSON object');
    body = Object.fromEntries(Object.entries(body).filter(([key]) => !READ_ONLY.has(key)));
    const extra = Object.keys(body).filter((k) => !FIELDS.has(k));
    if (extra.length) throw invalid(`unknown field${extra.length === 1 ? '' : 's'}: ${extra.join(', ')}`);
    if (typeof body.enabled !== 'boolean') throw invalid('enabled must be true or false');
    for (const field of ['machines', 'kinds', 'models', 'hours', 'concurrency', 'price', 'audience', 'verification']) {
        if (!Object.hasOwn(body, field)) throw invalid(`${field} is required`);
    }

    const machines = list(body.machines, 'machines', { max: 16, pattern: MACHINE });
    const kinds = list(body.kinds, 'kinds', { max: KINDS.size, allowed: KINDS });
    const models = list(body.models, 'models', { max: 32, pattern: MODEL });
    if (body.enabled && kinds.length === 0) throw invalid('enabled offer needs at least one kind');
    if (body.enabled && machines.length === 0) throw invalid('enabled offer needs at least one machine');
    if (kinds.includes('ai') && models.length === 0) throw invalid('the ai kind needs at least one model');

    if (!Array.isArray(body.hours)) throw invalid('hours must be an array of { start, end } windows');
    if (body.hours.length > 24) throw invalid('hours may list at most 24 windows');
    const hours = body.hours.map((w, i) => {
        if (!w || typeof w !== 'object' || Array.isArray(w)) throw invalid(`hours[${i}] must be { start, end }`);
        const keys = Object.keys(w);
        if (keys.some((k) => k !== 'start' && k !== 'end')) throw invalid(`hours[${i}] may only carry start and end`);
        const start = int(w.start, `hours[${i}].start`, 0, 23);
        const end = int(w.end, `hours[${i}].end`, 1, 24);
        if (start >= end) throw invalid(`hours[${i}] must start before it ends`);
        return { start, end };
    }).sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < hours.length; i++) if (hours[i].start < hours[i - 1].end) throw invalid('hours windows must not overlap');
    if (body.enabled && hours.length === 0) throw invalid('enabled offer needs at least one availability window');

    const concurrency = int(body.concurrency, 'concurrency', 1, 64);

    if (!body.price || typeof body.price !== 'object' || Array.isArray(body.price)) throw invalid('price must be { per, credits }');
    const priceKeys = Object.keys(body.price);
    if (priceKeys.some((k) => k !== 'per' && k !== 'credits')) throw invalid('price may only carry per and credits');
    if (!PRICE_PER.has(body.price.per)) throw invalid('price.per must be hour or million_tokens');
    if (!Number.isInteger(body.price.credits) || body.price.credits < 0 || body.price.credits > 1_000_000_000_000) throw invalid('price.credits must be a whole number of credits from 0 to 1000000000000 (0 volunteers)');
    const price = { per: body.price.per, credits: body.price.credits };

    if (!AUDIENCES.has(body.audience)) throw invalid('audience must be everyone, followers or group');
    let group = body.group == null ? null : body.group;
    if (body.audience === 'group') {
        if (group != null && typeof group !== 'string') throw invalid('audience group needs a group name');
        if (typeof group === 'string') group = group.trim();
        if (!group) {
            if (body.enabled) throw invalid('enabled audience group needs a group name');
            group = null;
        } else if (!GROUP.test(group)) {
            throw invalid('audience group needs a group name');
        }
    } else if (group != null && group !== '') {
        throw invalid('group is only used when audience is group');
    } else {
        group = null;
    }

    if (!body.verification || typeof body.verification !== 'object' || Array.isArray(body.verification)) throw invalid('verification must be { canaries, spot_reruns }');
    const vKeys = Object.keys(body.verification);
    if (vKeys.some((k) => k !== 'canaries' && k !== 'spot_reruns')) throw invalid('verification may only carry canaries and spot_reruns');
    if (typeof body.verification.canaries !== 'boolean' || typeof body.verification.spot_reruns !== 'boolean') throw invalid('verification.canaries and verification.spot_reruns must be true or false');
    const verification = { canaries: body.verification.canaries, spot_reruns: body.verification.spot_reruns };

    return {
        enabled: body.enabled,
        machines,
        kinds,
        models,
        hours,
        concurrency,
        price,
        audience: body.audience,
        group,
        verification,
    };
}

function present(row, updatedAt) {
    if (!row) return { ...defaults(), updated_at: null };
    let terms = row.terms;
    if (typeof terms === 'string') { try { terms = JSON.parse(terms); } catch { terms = {}; } }
    const base = defaults();
    return {
        ...base,
        ...(terms && typeof terms === 'object' ? terms : {}),
        enabled: !!row.enabled,
        price: { ...base.price, ...(terms && terms.price ? terms.price : {}) },
        verification: { ...base.verification, ...(terms && terms.verification ? terms.verification : {}) },
        updated_at: updatedAt == null ? null : Number(updatedAt),
    };
}

const problem = (status, code, detail) => Object.assign(new Error(detail), { status, code });
const unavailable = () => problem(503, 'run.contributor.check_unavailable', 'Run could not read which machines are yours; nothing was saved, try again');

/**
 * createContributorChoices({ db, now, ownedMachines }) → { get(subject), set(subject, body), inForce(subject), explain }
 * get returns the closed defaults when the person has never saved terms. set validates the complete document
 * and writes it in one statement; a refused document writes nothing.
 *
 * Only the person's own machines (Network's internal trust=user-owned list, the one job placement reads, owner
 * included): ownedMachines() answers those offers, read past any cache. An enabled document naming a machine
 * the list does not give this person is 422 run.contributor.not_your_machine; a list that cannot be read is 503
 * run.contributor.check_unavailable, never "none of yours" and never "all of them", and nothing is saved.
 * Turning the offer off needs no check. A save that waited on the check writes only if the terms did not change
 * meanwhile (409 run.contributor.changed), so a slow "on" never lands over the person's later "off".
 * inForce(subject) is what an enforcer may use: the saved terms with only the machines the person owns now
 * (terms saved before this check existed, or a machine that changed hands since, included), off when none is left.
 */
function createContributorChoices({ db, now = () => Date.now(), ownedMachines = null }) {
    const bare = (subject) => String(subject || '').replace(/^user:/, '');
    async function owned(person) {
        let list;
        try { list = typeof ownedMachines === 'function' ? await ownedMachines() : []; } catch { throw unavailable(); }
        if (!Array.isArray(list)) throw unavailable();
        return new Set(list.filter((o) => o && o.trust === 'user-owned' && o.kind === 'node' && o.owner === person
            && typeof o.node_id === 'string').map((o) => o.node_id));
    }
    async function get(subject) {
        const s = bare(subject);
        if (!SUBJECT.test(s)) return present(null);
        const row = await db.maybe('SELECT enabled, terms, updated_at FROM run_contributor_choices WHERE subject = $1', [s]);
        return present(row, row && row.updated_at);
    }
    async function set(subject, body) {
        const s = bare(subject);
        if (!SUBJECT.test(s)) throw problem(403, 'run.contributor.person_only', 'a person chooses contributor terms for themselves');
        const terms = normalize(body);
        const { enabled, ...rest } = terms;
        const values = [s, enabled, JSON.stringify(rest), now()];
        let row;
        if (!enabled) {
            // Each save moves updated_at forward, so a save that waited on the check can see it was overtaken.
            row = await db.maybe(`INSERT INTO run_contributor_choices (subject, enabled, terms, updated_at) VALUES ($1, $2, $3, $4)
                ON CONFLICT (subject) DO UPDATE SET enabled = EXCLUDED.enabled, terms = EXCLUDED.terms,
                updated_at = GREATEST(EXCLUDED.updated_at, run_contributor_choices.updated_at + 1) RETURNING updated_at`, values);
        } else {
            const before = await db.maybe('SELECT updated_at FROM run_contributor_choices WHERE subject = $1', [s]);
            const mine = await owned(s);
            const notYours = terms.machines.filter((m) => !mine.has(m));
            if (notYours.length) {
                throw problem(422, 'run.contributor.not_your_machine', `not one of your machines: ${notYours.join(', ')}; only a machine you paired with OpenVibe Link can be offered`);
            }
            row = before
                ? await db.maybe(`UPDATE run_contributor_choices SET enabled = $2, terms = $3, updated_at = GREATEST($4, updated_at + 1)
                    WHERE subject = $1 AND updated_at = $5 RETURNING updated_at`, [...values, before.updated_at])
                : await db.maybe(`INSERT INTO run_contributor_choices (subject, enabled, terms, updated_at) VALUES ($1, $2, $3, $4)
                    ON CONFLICT (subject) DO NOTHING RETURNING updated_at`, values);
            if (!row) {
                // The same document sent twice at once (a double click, a retry) is one save, not a conflict.
                const { updated_at: at, ...current } = await get(s);
                let same = false;
                try { same = JSON.stringify(normalize(current)) === JSON.stringify(terms); } catch { same = false; }
                if (same) return present({ enabled, terms: rest }, at);
                throw problem(409, 'run.contributor.changed', 'your terms changed while your machines were checked; nothing was saved, read them and try again');
            }
        }
        return present({ enabled, terms: rest }, row.updated_at);
    }
    async function inForce(subject) {
        const terms = await get(subject);
        if (!terms.enabled) return { ...terms, dropped: [] };
        const mine = await owned(bare(subject));
        const machines = terms.machines.filter((m) => mine.has(m));
        return { ...terms, machines, enabled: machines.length > 0, dropped: terms.machines.filter((m) => !mine.has(m)) };
    }
    return { get, set, inForce, explain: EXPLAIN };
}

module.exports = { createContributorChoices, normalize, EXPLAIN };
