'use strict';

/**
 * Starting a creation workflow (plan new 337): POST /api/v1/workflows/:id/runs turns a person's filled-in form into one
 * run of the role that runs the workflow's blueprint (the Blog post's Writer), in that role's first step. The run is
 * an ordinary linux job, so placement, metering, events and the job stream are the engine's own.
 *
 * - Off unless RUN_WORKFLOW_STARTS is on (open()); the /workflows card offers the start call only then.
 * - Only a workflow that passed review (server/plays/create.js listed()) starts; the race starts at POST /races.
 * - A person starts it, through a first-party service acting for them (X-OV-Subject), never a service for itself.
 * - The form is filled and the blueprint compiled by openvibe-sdk/agents/blueprint compile() with no install: a run
 *   of a version once, so every tool asks first and the money budget is at most the SDK's once-only cap. The role
 *   gets its share of that budget (the play's budget.split), as a race side does.
 * - A model the person picks wins over the blueprint's pick.
 * - The Idempotency-Key is permanent, as for POST /jobs: a repeat answers the first run, other inputs under the same
 *   key are 409.
 * - While Run drains for an update (server/drain.js) a new run is refused 503 run.draining and its row rolled back; a
 *   repeat of a run already admitted still answers it.
 */
const contracts = require('openvibe-contracts');
const blueprints = require('openvibe-sdk/agents/blueprint');
const { fail } = require('../util');
const { checkLimits, IDEMPOTENCY_RE } = require('../api/v1');
const create = require('./create');
const { MACHINE_CLASS } = require('./race');
const { createDrain } = require('../drain');

const START_KEYS = new Set(['inputs', 'model']);
const MEM_BYTES = 512 * 1024 * 1024;
const DEFAULT_SECONDS = 300;

/** Whether this deployment starts creation workflows at all. The route and the /workflows card both read this. */
const open = (config) => !!(config && config.workflows && config.workflows.starts);

/** The role a form starts: the first role that runs the blueprint, in the first step it works in. */
function writerOf({ play, blueprint }) {
    const ref = blueprints.ref(blueprint);
    const role = play.roles.find((r) => r.agent === ref);
    const phase = play.phases.find((ph) => ph.roles.includes(role.id));
    return { ref, role, phase };
}

/** The person's own words for the run: each field of the form by its label, with its default when left empty. */
function textOf(blueprint, given) {
    return blueprint.inputs.map((i) => {
        const v = given[i.id] === undefined || given[i.id] === '' ? i.default : given[i.id];
        return v === undefined ? null : `${i.label}: ${v}`;
    }).filter(Boolean).join('\n');
}

/** A share of a budget: the role's part of the play's split, never more than the whole. */
function shareOf(budget, share) {
    const out = {};
    if (budget.usd != null) out.usd = Math.floor(budget.usd * share * 1e6) / 1e6;
    if (budget.seconds != null) out.seconds = Math.max(1, Math.floor(budget.seconds * share));
    if (budget.steps != null) out.steps = Math.max(1, Math.floor(budget.steps * share));
    return out;
}

/**
 * The job one start makes, from a listed workflow and the request body → { body, start, writer }. Throws a RunError
 * (400 for the request's shape, 422 for the form) before anything is stored.
 */
function jobOf(workflow, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'run.invalid_request', 'the body must be a JSON object { inputs, model? }');
    const extra = Object.keys(body).filter((k) => !START_KEYS.has(k));
    if (extra.length) fail(400, 'run.invalid_request', `unknown field${extra.length > 1 ? 's' : ''}: ${extra.join(', ')}`);
    const given = body.inputs === undefined ? {} : body.inputs;
    if (!given || typeof given !== 'object' || Array.isArray(given)) fail(400, 'run.invalid_request', 'inputs must be an object of the form\'s fields');
    const { play, blueprint, destination } = workflow;
    // A field is words, a number or yes/no. compile() would turn null, an object or a list into the words "null",
    // "[object Object]" or "a,b" (a required field left null would pass as "null"), and a run would start on them.
    const mistyped = blueprint.inputs.filter((i) => given[i.id] !== undefined && !['string', 'number', 'boolean'].includes(typeof given[i.id]))
        .map((i) => ({ at: `/inputs/${i.id}`, why: `${i.label} is words, a number or yes or no, never null, an object or a list` }));
    if (mistyped.length) fail(422, 'run.invalid_input', `the form is not filled in right: ${mistyped.map((e) => `${e.at}: ${e.why}`).join('; ')}`, { errors: mistyped });
    let compiled;
    try { compiled = blueprints.compile(blueprint, { inputs: given, text: textOf(blueprint, given) }); } catch (e) {
        if (e && e.name === 'BlueprintError') fail(422, 'run.invalid_input', `the form is not filled in right: ${e.message}`, { errors: e.errors });
        throw e;
    }
    const writer = writerOf(workflow);
    const share = (play.budget && play.budget.split && play.budget.split[writer.role.id]) || 1;
    const budget = shareOf(compiled.start.budget || {}, share);
    const start = { ...compiled.start, play: play.id, budget };
    if (body.model !== undefined) start.model = body.model;
    const checked = contracts.validate('agents.run-start@1', start);
    if (!checked.valid) fail(400, 'run.invalid_request', checked.errors.map((e) => `${e.path} ${e.message}`).join('; '));
    // A model the person picks always wins over the blueprint's own pick.
    const dispatch = body.model ? { ...compiled.dispatch, pin: body.model.id } : compiled.dispatch;
    const wall = (budget.seconds || DEFAULT_SECONDS) * 1000;
    const job = {
        class: MACHINE_CLASS,
        args: {
            play: play.id, play_version: play.version, role: writer.role.id, phase: writer.phase.id, blueprint: writer.ref,
            start, loop: { ...compiled.loop, budget }, dispatch, destination: { site: destination.site, tool: destination.tool },
        },
        limits: { wall_ms: wall, cpu_ms: wall, mem_bytes: MEM_BYTES },
    };
    const shape = contracts.validate('run.job-create-request@1', job);
    if (!shape.valid) fail(422, 'run.invalid_input', `the run is not a run.job-create-request@1: ${shape.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`);
    return { body: job, start, writer };
}

/** createWorkflowStarts({ config, db, jobs, events, stream, now, log, drain }) → { open, start }. */
function createWorkflowStarts({ config, db, jobs, events, stream, now = () => Date.now(), log = console, drain = createDrain() } = {}) {
    async function start({ projectId, requester, via, id, body, idempotencyKey, traceparent }) {
        if (!open(config)) fail(404, 'run.workflow_not_open', 'starting creation workflows is off on this deployment');
        if (!/^user:/.test(String(requester || ''))) {
            fail(403, 'run.workflow_person_required', 'a person starts a workflow: a first-party service acting for them (X-OV-Subject), never a service for itself');
        }
        const workflow = create.listed().find((w) => w.play.id === id);
        if (!workflow) fail(404, 'run.workflow_not_found', 'no creation workflow by that id is listed here');
        // The key is stored as workflow:<id>:<key>, and the job's read result holds it to the contract's 128 characters:
        // a longer one would be stored and queued, then answered 500 on this call, every retry and every read of the job.
        const prefix = `workflow:${id}:`;
        const key = `${prefix}${idempotencyKey}`;
        if (!IDEMPOTENCY_RE.test(key)) {
            fail(422, 'run.invalid_input', `the Idempotency-Key is at most ${128 - prefix.length} characters for this workflow (Run keeps it as ${prefix}<key>)`);
        }
        const made = jobOf(workflow, body);
        checkLimits({ ...made.body, inputs: [] }, config.limits);
        const at = now();
        const out = await drain.admit(() => db.tx(async (t) => {
            const minted = await jobs.mint(t, made.body, { projectId, requester, via, idempotencyKey: key, now: at });
            if (minted.created) await events.queued(t, minted.row, { traceparent });
            if (minted.created) drain.refuseNew();
            return minted;
        }));
        if (out.created) {
            stream.seed(out.row);
            log.log(`[Run] workflow ${id}: ${made.writer.role.id} run ${out.row.id} queued`);
        }
        return {
            created: out.created,
            job: jobs.readResult(out.row),
            workflow: { play: id, version: workflow.play.version, role: made.writer.role.id, phase: made.writer.phase.id, blueprint: made.writer.ref },
        };
    }
    return { open: () => open(config), start };
}

module.exports = { createWorkflowStarts, jobOf, open, writerOf, textOf, shareOf };
