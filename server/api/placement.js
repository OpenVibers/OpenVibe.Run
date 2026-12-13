'use strict';
/**
 * A person's choice of machines (12-13, server/placement-choices.js), for openvibe.computer's switch and any client:
 *
 *   GET /api/v1/me/placement          { community, updated_at, official_only, explain }
 *   PUT /api/v1/me/placement          { community: true|false }   the person themselves (their own token), never a service
 */
const express = require('express');
const { http } = require('openvibe-contracts');

const EXPLAIN = 'Official machines are OpenVibe\'s own and the companies it rents from. Community machines are other people\'s computers '
    + 'lent through OpenVibe Link: each job runs in its own sandbox with none of their sign-ins, but the person who owns the computer could '
    + 'still look inside it, so use them only for work where that would not matter to you.';

function placementRouter({ choices }) {
    const r = express.Router();
    const person = (req, res) => {
        if (req.principal && req.principal.kind === 'user' && req.principal.subject) return req.principal.subject;
        http.sendProblem(res, req.principal && req.principal.kind !== 'anonymous' ? 403 : 401, 'run.placement.person_only',
            { detail: 'sign in as yourself to choose your machines', ctx: req.ov });
        return null;
    };
    const out = (v) => ({ community: v.community, official_only: !v.community, updated_at: v.updated_at, explain: EXPLAIN });
    r.get('/me/placement', async (req, res, next) => {
        const s = person(req, res); if (!s) return;
        try { res.json(out(await choices.get(s))); } catch (e) { next(e); }
    });
    r.put('/me/placement', async (req, res, next) => {
        const s = person(req, res); if (!s) return;
        if (typeof (req.body && req.body.community) !== 'boolean') return http.sendProblem(res, 422, 'run.placement.invalid', { detail: 'community is true or false', ctx: req.ov });
        try { res.json(out(await choices.set(s, req.body.community))); } catch (e) { next(e); }
    });
    return r;
}

module.exports = { placementRouter, EXPLAIN };
