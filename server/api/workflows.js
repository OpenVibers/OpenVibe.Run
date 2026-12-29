'use strict';

/**
 * Starting a creation workflow on the Run API (plan new 337, server/plays/start.js):
 *
 * | Method & path                 | Capability     | Request → answer                                                   |
 * |-------------------------------|----------------|--------------------------------------------------------------------|
 * | POST /workflows/:id/runs      | run.job.submit | { inputs, model? } → 201 { created, job, workflow } (200 a repeat) |
 *
 * Off unless RUN_WORKFLOW_STARTS is on (404 run.workflow_not_open). A delegated token is required: a first-party
 * service acting for the person (X-OV-Subject + X-OV-Project). The Idempotency-Key header works as on POST /jobs.
 */
const express = require('express');
const { idempotencyKey } = require('./v1');

function workflowsRouter({ starts, apiAuth }) {
    const r = express.Router();
    const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

    r.post('/workflows/:id/runs', apiAuth.requireCapability('run.job.submit'), wrap(async (req, res) => {
        const scope = apiAuth.requireProject(req, { delegated: true });
        const out = await starts.start({
            projectId: scope.project, requester: scope.requester, via: scope.via, id: req.params.id, body: req.body,
            idempotencyKey: idempotencyKey(req, {}), traceparent: req.ov && req.ov.traceparent,
        });
        res.status(out.created ? 201 : 200).json(out);
    }));

    return r;
}

module.exports = { workflowsRouter };
