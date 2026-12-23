'use strict';
/**
 * Whose machines run your work (the owner, 2026-12-13: "people can choose (by default as well) to only run on official
 * OpenVibe hardware and that community can be risky so only use for tasks where it may not matter to you").
 *
 * Two kinds of machine serve other people (OpenVibe.Bot marks them; only the owner rank marks one official):
 *   official   OpenVibe's own machines (trust first-party), and the companies OpenVibe rents from (partner, external)
 *   community  someone else's computer lent through OpenVibe Link (trust community): each job runs in its own sandbox
 *              as a separate user with none of its owner's sign-ins, but the person who owns that computer could still
 *              look inside it, so it suits work where that would not matter to you.
 *
 * Everyone starts on official machines only. A person turns community machines on for themselves (PUT
 * /api/v1/me/placement); a job or session with no person behind it (a service's own work) never goes to one. Your own
 * machines (user-owned) are yours either way.
 *
 *   get(subject, { strict, fresh }?) → { community, updated_at }      allowsCommunity(subject) → boolean      set(subject, community)
 */
const { createContributorChoices } = require('./contributor-choices');
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

function createPlacementChoices({ db, now = () => Date.now(), ttlMs = 30_000 }) {
    const cache = new Map();
    const contributors = createContributorChoices({ db, now });
    // strict: a read that fails throws instead of answering "official machines only" (the compute autoscaler must not
    // rent a machine because a choice could not be read); placement keeps the safe answer.
    // fresh: past the cache, as the database has it now (the autoscaler's recount right before a purchase).
    async function get(subject, { strict = false, fresh = false } = {}) {
        const s = String(subject || '').replace(/^user:/, '');
        if (!db || !SUBJECT.test(s)) return { community: false, updated_at: null };
        const hit = cache.get(s);
        if (!fresh && hit && hit.at > now() - ttlMs) return hit.v;
        let row;
        try { row = await db.maybe('SELECT community, updated_at FROM run_placement_choices WHERE subject = $1', [s]); } catch (e) {
            if (strict) throw e;
            return { community: false, updated_at: null };   // not cached: a failed read is never remembered as a choice
        }
        const v = { community: !!(row && row.community), updated_at: row && row.updated_at != null ? Number(row.updated_at) : null };
        cache.set(s, { v, at: now() });
        if (cache.size > 10_000) cache.clear();
        return v;
    }
    async function set(subject, community) {
        const s = String(subject || '').replace(/^user:/, '');
        if (!SUBJECT.test(s)) throw Object.assign(new Error('a person chooses for themselves'), { status: 403, code: 'run.placement.person_only' });
        await db.query(`INSERT INTO run_placement_choices (subject, community, updated_at) VALUES ($1, $2, $3)
            ON CONFLICT (subject) DO UPDATE SET community = EXCLUDED.community, updated_at = EXCLUDED.updated_at`, [s, !!community, now()]);
        cache.delete(s);
        return get(s);
    }
    return { get, set, allowsCommunity: async (subject) => (await get(subject)).community, contributors };
}

module.exports = { createPlacementChoices };
