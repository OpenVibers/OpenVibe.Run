'use strict';

/**
 * A person's own creation workflows on the Run API (plan new 337, server/plays/submissions.js):
 *
 * | Method & path                  | Capability     | Request → answer                                                       |
 * |--------------------------------|----------------|------------------------------------------------------------------------|
 * | POST /workflows/submissions    | run.job.submit | { play, blueprint, destination } → 201 { created, review, workflow }   |
 * |                                |                | (200 the same again; 422 run.workflow_review_failed with its review)   |
 * | GET  /workflows/submissions    | run.job.read   | ?cursor= → { workflows, next_cursor }: a page of the person's own that |
 * |                                |                | pass review today; next_cursor leads past rows that fail, null at end  |
 *
 * Off unless RUN_WORKFLOW_SUBMISSIONS is on (404 run.workflow_submissions_closed). A delegated token is required: a
 * first-party service acting for the person (X-OV-Subject + X-OV-Project).
 */
const express = require('express');

function workflowSubmissionsRouter({ submissions, apiAuth }) {
    const r = express.Router();
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
    const scopeOf = (req) => {
        const s = apiAuth.requireProject(req, { delegated: true });
        return { projectId: s.project, requester: s.requester, via: s.via };
    };

    r.post('/workflows/submissions', apiAuth.requireCapability('run.job.submit'), wrap(async (req, res) => {
        const out = await submissions.submit({ ...scopeOf(req), body: req.body });
        res.status(out.created ? 201 : 200).json(out);
    }));

    r.get('/workflows/submissions', apiAuth.requireCapability('run.job.read'), wrap(async (req, res) => {
        res.json(await submissions.list({ ...scopeOf(req), query: req.query }));
    }));

    return r;
}

module.exports = { workflowSubmissionsRouter };
