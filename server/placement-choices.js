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
 *
 * A failed read is never remembered as a choice: nothing is cached, so the person's real choice is back on the next
 * read. get() answers it "official machines only" (placement fails closed); get(…, { strict: true }) throws instead,
 * for a caller that must not take that as the person's answer (their own GET, a pinned job, the compute autoscaler).
 * A read that overlapped a save is answered but never cached, so a slow read of the old choice cannot stand in for a
 * newer one for 30 s.
 */
const { createContributorChoices } = require('./contributor-choices');
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

function createPlacementChoices({ db, now = () => Date.now(), ttlMs = 30_000, ownedMachines = null }) {
    const cache = new Map();
    let writes = 0;   // bumped as each save starts and ends: a read that overlapped one is answered, not cached
    // Contributor terms name only the person's own machines: ownedMachines() is Network's internal user-owned list.
    const contributors = createContributorChoices({ db, now, ownedMachines });
    // strict: a read that fails throws instead of answering "official machines only" (the compute autoscaler must not
    // rent a machine because a choice could not be read); placement keeps the safe answer.
    // fresh: past the cache, as the database has it now (the autoscaler's recount right before a purchase).
    async function get(subject, { strict = false, fresh = false } = {}) {
        const s = String(subject || '').replace(/^user:/, '');
        if (!db || !SUBJECT.test(s)) return { community: false, updated_at: null };
        const hit = cache.get(s);
        if (!fresh && hit && hit.at > now() - ttlMs) return hit.v;
        const seen = writes;
        let row;
        try { row = await db.maybe('SELECT community, updated_at FROM run_placement_choices WHERE subject = $1', [s]); } catch (e) {
            if (strict) throw e;
            return { community: false, updated_at: null };   // not cached: a failed read is never remembered as a choice
        }
        const v = { community: !!(row && row.community), updated_at: row && row.updated_at != null ? Number(row.updated_at) : null };
        // A save that started or ended while this read was out may be newer than what it read: answered, not cached.
        if (seen === writes) remember(s, v);
        return v;
    }
    function remember(s, v) {
        cache.set(s, { v, at: now() });
        if (cache.size > 10_000) cache.clear();
        return v;
    }
    async function set(subject, community) {
        const s = String(subject || '').replace(/^user:/, '');
        if (!SUBJECT.test(s)) throw Object.assign(new Error('a person chooses for themselves'), { status: 403, code: 'run.placement.person_only' });
        cache.delete(s);
        writes++;
        const at = now();
        try {
            await db.query(`INSERT INTO run_placement_choices (subject, community, updated_at) VALUES ($1, $2, $3)
                ON CONFLICT (subject) DO UPDATE SET community = EXCLUDED.community, updated_at = EXCLUDED.updated_at`, [s, !!community, at]);
        } finally {
            writes++;
            // Two saves at once may land in either order: the next read asks the database, never this save's guess.
            cache.delete(s);
        }
        // What was written is the answer: a read failing right after the write must not report the old choice.
        return { community: !!community, updated_at: at };
    }
    const allowsCommunity = async (subject) => {
        try { return (await get(subject)).community; } catch { return false; }
    };
    return { get, set, allowsCommunity, contributors };
}

module.exports = { createPlacementChoices };
