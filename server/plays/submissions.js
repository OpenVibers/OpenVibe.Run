'use strict';

/**
 * A person's own creation workflows (plan new 337): they send a play, its blueprint and its destination, get back the
 * same review() OpenVibe's own workflows pass (server/plays/create.js), and Run keeps the ones that pass, for them.
 *
 *   submit({ projectId, requester, via, body }) → { created, review, workflow }    201 new, 200 the same again
 *   list({ projectId, requester, via })         → { workflows: [...] }             the ones that pass review today
 *
 * Off unless RUN_WORKFLOW_SUBMISSIONS is on (404 run.workflow_submissions_closed), read on every call. Only a person may
 * send one (a first-party service acting for them), and both documents name that person as their author, so nobody
 * lists a workflow as OpenVibe's or as someone else's. A play version never changes: the same version again answers
 * the first one, other documents under it are 409. A failing workflow is answered with its review and kept nowhere.
 * Each kept one is reviewed again when it is listed, so one that passed an older review and fails today's is not listed.
 * They are listed only to the person who sent them, through the same project and service; nothing here is public.
 */
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { fail } = require('../util');
const create = require('./create');
const race = require('./race');

const PARTS = ['play', 'blueprint', 'destination'];
const DESTINATION = ['site', 'name', 'tool', 'lands', 'needs'];
const MAX_BYTES = 64 * 1024;
const MAX_LISTED = 200;
/** run_workflow_submissions.play_version is a Postgres integer; agents.play@1 sets no upper bound on a version. */
const MAX_VERSION = 2147483647;

const isObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
/** JSON with sorted keys: the same documents give the same digest, whatever order their keys came in. */
const canonical = (v) => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
    : isObject(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
const digestOf = (w) => crypto.createHash('sha256').update(canonical(w)).digest('hex');

/** The request's shape, before review: three parts, a plain destination, a play version, within the size cap. */
function shape(body) {
    if (!isObject(body)) fail(400, 'run.invalid_request', 'send { play, blueprint, destination }');
    const extra = Object.keys(body).filter((k) => !PARTS.includes(k));
    if (extra.length) fail(400, 'run.invalid_request', `unknown field: ${extra.join(', ')}`);
    const missing = PARTS.filter((k) => !isObject(body[k]));
    if (missing.length) fail(400, 'run.invalid_request', `each of play, blueprint and destination is an object: ${missing.join(', ')}`);
    if (Buffer.byteLength(JSON.stringify(body)) > MAX_BYTES) fail(413, 'run.workflow_too_large', `a workflow is at most ${MAX_BYTES / 1024} KiB`);
    const d = body.destination;
    const odd = Object.keys(d).filter((k) => !DESTINATION.includes(k) || typeof d[k] !== 'string' || d[k].length > 600);
    if (odd.length) fail(400, 'run.invalid_request', `destination has only ${DESTINATION.join(', ')}, each words of at most 600 characters: ${odd.join(', ')}`);
    if (!Number.isInteger(body.play.version) || body.play.version < 1 || body.play.version > MAX_VERSION) {
        fail(422, 'run.invalid_input', `a submitted play names its version (1 to ${MAX_VERSION})`);
    }
}

/** The ids Run's own plays and blueprints use: a person's workflow takes others, so it is never mistaken for one. */
function ownIds() {
    const official = create.listed();
    return {
        plays: new Set([...race.plays().map((p) => p.id), ...official.map((w) => w.play.id)]),
        blueprints: new Set(official.map((w) => w.blueprint.id)),
    };
}

function createWorkflowSubmissions({ config, db, now = () => Date.now() }) {
    const open = () => Boolean(config.workflows && config.workflows.submissions);

    function person(requester) {
        if (!open()) fail(404, 'run.workflow_submissions_closed', 'sending your own workflow is not open on this deployment');
        const who = ids.parseSubject(String(requester || ''));
        if (!who || who.type !== 'user') fail(403, 'run.workflow_person_required', 'a person sends their own workflow: a first-party service acting for them (X-OV-Subject), never a service for itself');
        return who.id;
    }

    const view = (row) => ({ ...row.documents, submitted_at: new Date(Number(row.created_at)).toISOString() });

    async function submit({ projectId, requester, via, body }) {
        const subject = person(requester);
        shape(body);
        const workflow = { play: body.play, blueprint: body.blueprint, destination: body.destination };
        const you = { type: 'user', id: subject };
        const notYours = ['play', 'blueprint'].filter((k) => canonical(workflow[k].author) !== canonical(you));
        if (notYours.length) {
            fail(422, 'run.workflow_not_yours', `you are the author: ${notYours.join(' and ')} name author ${JSON.stringify(you)}`);
        }
        const ids = ownIds();
        if (ids.plays.has(workflow.play.id) || ids.blueprints.has(workflow.blueprint.id)) {
            fail(409, 'run.workflow_id_taken', 'that id is one of OpenVibe.Run\'s own workflows: give your play and blueprint ids of their own');
        }
        const result = create.review(workflow);
        if (!result.ok) fail(422, 'run.workflow_review_failed', 'the workflow did not pass review: nothing was kept', { review: result });

        // No await between the switch's check above and this write: a switch turned off is seen by the next request.
        const digest = digestOf(workflow);
        const key = [projectId, subject, via || '', workflow.play.id, workflow.play.version];
        const made = await db.maybe(`INSERT INTO run_workflow_submissions (project_id, subject, via, play_id, play_version, documents, digest, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING *`, [...key, JSON.stringify(workflow), digest, now()]);
        const row = made || await db.maybe(`SELECT * FROM run_workflow_submissions
            WHERE project_id = $1 AND subject = $2 AND via = $3 AND play_id = $4 AND play_version = $5`, key);
        if (!row) throw new Error('a workflow submission was neither written nor found');
        if (row.digest !== digest) {
            fail(409, 'run.workflow_version_taken', `${workflow.play.id} version ${workflow.play.version} is already yours with other documents: a version never changes, so send it as the next version`);
        }
        return { created: Boolean(made), review: result, workflow: view(row) };
    }

    async function list({ projectId, requester, via }) {
        const subject = person(requester);
        const rows = await db.many(`SELECT * FROM run_workflow_submissions WHERE project_id = $1 AND subject = $2 AND via = $3
            ORDER BY created_at DESC, play_id, play_version DESC LIMIT ${MAX_LISTED}`, [projectId, subject, via || '']);
        return { workflows: rows.filter((row) => create.review(row.documents).ok).map(view) };
    }

    return { submit, list, open };
}

module.exports = { createWorkflowSubmissions, digestOf, MAX_BYTES };
