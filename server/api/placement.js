'use strict';
/**
 * A person's choice of machines (12-13, server/placement-choices.js), for openvibe.computer's switch and any client:
 *
 *   GET /api/v1/me/placement          { community, updated_at, official_only, explain }
 *   PUT /api/v1/me/placement          { community: true|false }   the person themselves (their own token), never a service
 *
 * And the contributor's own offer of their machines (plan new 339, server/contributor-choices.js):
 *
 *   GET /api/v1/me/contributor        { enabled, machines, kinds, models, hours, concurrency, price, audience, group,
 *                                       verification, updated_at, explain }   closed defaults until saved
 *   PUT /api/v1/me/contributor        the same complete document; 422 run.contributor.invalid on bad terms,
 *                                       422 run.contributor.not_your_machine, 409 run.contributor.changed,
 *                                       503 run.contributor.check_unavailable (nothing saved)
 */
const express = require('express');
const { http } = require('openvibe-contracts');

const EXPLAIN = 'Official machines are OpenVibe\'s own and the companies it rents from. Community machines are other people\'s computers '
    + 'lent through OpenVibe Link: each job runs in its own sandbox with none of their sign-ins, but the person who owns the computer could '
    + 'still look inside it, so use them only for work where that would not matter to you.';

const CONTRIBUTOR_EXPLAIN = require('../contributor-choices').EXPLAIN;

function placementRouter({ choices }) {
    const r = express.Router();
    const contributors = choices.contributors;
    const person = (req, res, code = 'run.placement.person_only', detail = 'sign in as yourself to choose your machines') => {
        if (req.principal && req.principal.kind === 'user' && req.principal.subject) return req.principal.subject;
        http.sendProblem(res, req.principal && req.principal.kind !== 'anonymous' ? 403 : 401, code,
            { detail, ctx: req.ov });
        return null;
    };
    const contributorPerson = (req, res) => person(req, res, 'run.contributor.person_only', 'sign in as yourself to choose contributor terms');
    const withExplain = (v) => ({ ...v, explain: CONTRIBUTOR_EXPLAIN });
    const out = (v) => ({ community: v.community, official_only: !v.community, updated_at: v.updated_at, explain: EXPLAIN });
    r.get('/me/placement', async (req, res, next) => {
        const s = person(req, res); if (!s) return;
        try { res.json(out(await choices.get(s, { strict: true }))); } catch (e) { next(e); }
    });
    r.put('/me/placement', async (req, res, next) => {
        const s = person(req, res); if (!s) return;
        if (typeof (req.body && req.body.community) !== 'boolean') return http.sendProblem(res, 422, 'run.placement.invalid', { detail: 'community is true or false', ctx: req.ov });
        try { res.json(out(await choices.set(s, req.body.community))); } catch (e) { next(e); }
    });
    r.get('/me/contributor', async (req, res, next) => {
        const s = contributorPerson(req, res); if (!s) return;
        try { res.json(withExplain(await contributors.get(s))); } catch (e) { next(e); }
    });
    r.put('/me/contributor', async (req, res, next) => {
        const s = contributorPerson(req, res); if (!s) return;
        try { res.json(withExplain(await contributors.set(s, req.body))); }
        catch (e) {
            if (e && [403, 409, 422, 503].includes(e.status)) return http.sendProblem(res, e.status, e.code || 'run.contributor.invalid', { detail: e.message, ctx: req.ov });
            next(e);
        }
    });
    return r;
}

module.exports = { placementRouter, EXPLAIN };
