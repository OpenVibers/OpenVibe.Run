'use strict';

/**
 * Creation workflows (plan new 337): a play that makes something on a site, next to the race. Each one is two
 * documents and a destination:
 *
 *   play         agents.play@1: who works on it, in what steps, and who checks whose work (the same shape as the race)
 *   blueprint    agents.blueprint@1: the agent the play runs: the form a person fills in (INPUTS), the model (BRAIN),
 *                the tools (HANDS), what it makes (MAKES); the play's writer role names it by its versioned id
 *   destination  the site it lands on and the tool that puts it there
 *
 * review(workflow) is the one path to the list. A workflow written by OpenVibe and one written by anyone else pass
 * the same checks: nothing below reads `author`. Run lists only the workflows that pass.
 */
const contracts = require('openvibe-contracts');
const blueprints = require('openvibe-sdk/agents/blueprint');
const permissions = require('openvibe-sdk/agents/rules');

const site = (tool) => (/^ov:([a-z][a-z0-9-]*)\./.exec(String(tool || '')) || [])[1] || null;

/**
 * review({ play, blueprint, destination }) → { ok, errors: [{ at, why }] }. The rules: both documents are valid
 * (the contracts and the SDK's blueprint rules); both are public, and the blueprint is a published version; it has
 * a form and a model; one role of the play runs this blueprint at its version, and no role or team runs an agent
 * review has not seen; for every role that runs it, another role, on a model of another family, checks that role's
 * work against a written bar in a step after the work; and the tool that writes to the destination, like every tool
 * of that site, is among its tools, says ask on every entry naming it, and asks the person first, attended or not, as
 * the SDK's permission rules decide it at the blueprint's level (the last matching entry wins there, and an
 * unattended ask is allowed at approve-for-me and full).
 */
function review(workflow) {
    const errors = [];
    const no = (at, why) => errors.push({ at, why });
    const { play, blueprint, destination } = workflow || {};
    const shape = contracts.validate('agents.play@1', play);
    if (!shape.valid) shape.errors.forEach((e) => no(`/play${e.path === '/' ? '' : e.path}`, e.message));
    const bp = contracts.validate('agents.blueprint@1', blueprint);
    if (!bp.valid) bp.errors.forEach((e) => no(`/blueprint${e.path === '/' ? '' : e.path}`, e.message));
    else blueprints.validate(blueprint).errors.forEach((e) => no(`/blueprint${e.at}`, e.why));
    if (errors.length) return { ok: false, errors };

    if (play.visibility !== 'public') no('/play/visibility', 'only a public play is listed');
    if (blueprint.visibility !== 'public' || blueprint.state !== 'published') no('/blueprint', 'only a public, published version is listed');
    if (!(blueprint.inputs || []).length) no('/blueprint/inputs', 'a creation workflow has a form: at least one input');
    if (!blueprint.brain || !blueprint.brain.pick) no('/blueprint/brain', 'it says which model it uses');

    const ref = blueprints.ref(blueprint);
    // Every role that runs this blueprint does its work, so each one is checked, not only the first in the list.
    const makers = play.roles.filter((r) => r.agent === ref);
    if (!makers.length) no('/play/roles', `one role runs ${ref}`);
    play.roles.forEach((r, i) => {
        if (r.agent && r.agent !== ref) no(`/play/roles/${i}/agent`, `only ${ref} runs here: review has not seen ${r.agent}`);
    });
    if (blueprint.team != null) no('/blueprint/team', 'its team\'s blueprints have not been reviewed');

    const phases = play.phases || [];
    makers.forEach((maker) => {
        const worked = phases.findIndex((ph) => ph.roles.includes(maker.id));
        const checks = (play.checks || []).filter((c) => c.of === maker.id && c.by !== maker.id
            && typeof c.bar === 'string' && c.bar.trim()
            && (play.roles.find((r) => r.id === c.by) || {}).model === 'other-family');
        if (!checks.length) no('/play/checks', `another role, on a model of another family, checks ${maker.id} against a written bar`);
        else if (!checks.some((c) => worked >= 0 && phases.some((ph, i) => i > worked && ph.roles.includes(c.by)))) {
            no('/play/phases', `${checks[0].by} has a step after ${maker.id}'s work`);
        }
    });

    const d = destination || {};
    const tools = (blueprint.hands && blueprint.hands.tools) || [];
    const rules = permissions.fromBlueprint(blueprint);
    const level = (blueprint.rules && blueprint.rules.level) || 'ask';
    // Every entry naming the tool says ask, and the SDK's rules decide ask: then a runner that keeps the first entry of
    // a tool named twice (agents/local registers the second as name_2) and the rules that keep the last one agree.
    const asksFirst = (tool) => tools.every((t) => t.tool !== tool || t.mode === 'ask')
        && [true, false].every((attended) => permissions.decide(rules, { action: tool }, { attended, level }).effect !== 'allow');
    const ASKS = 'writing to a person\'s site asks them first, attended or not (mode ask on every entry, none allowing it, at level ask or auto-edits)';
    if (!d.site || !d.name || !d.lands) no('/destination', 'it says where the work lands: site, name and in words');
    else if (site(d.tool) !== d.site) no('/destination/tool', `a tool of ${d.site} (ov:${d.site}.…)`);
    else if (!tools.some((t) => t.tool === d.tool)) no('/destination/tool', 'the tool that writes there is one of its tools');
    else if (!asksFirst(d.tool)) no('/destination/tool', ASKS);
    if (d.site) {
        tools.forEach((t, i) => {
            if (t.tool !== d.tool && site(t.tool) === d.site && !asksFirst(t.tool)) no(`/blueprint/hands/tools/${i}`, ASKS);
        });
    }
    return { ok: errors.length === 0, errors };
}

/** OpenVibe's own Blog post workflow: notes checked by another model family, then a draft the person reviews. */
function blogPost() {
    const blueprint = {
        id: 'bp_run-blog-post', version: 1, state: 'published', published_at: '2026-12-22T00:00:00.000Z',
        name: 'Blog post', summary: 'Writes a post for your OpenVibe.Blog from a topic, as a draft you review and publish.',
        author: { type: 'service', id: 'run' }, visibility: 'public', tags: ['blog', 'create'],
        inputs: [
            { id: 'blog', type: 'text', label: 'Your blog', help: 'Its handle on OpenVibe.Blog.', required: true },
            { id: 'topic', type: 'text', label: 'What it is about', help: 'A sentence or two, with any links you want used.', required: true },
            { id: 'length', type: 'choice', label: 'Length', choices: ['short', 'medium', 'long'], default: 'medium' },
        ],
        brain: { pick: 'size', size: 'medium', rungs: ['machine', 'plan', 'key', 'allowance', 'credits'] },
        knows: { instructions: 'Write notes for a {{length}} post on the blog {{blog}} about: {{topic}}. Say only what the '
            + 'person gave you or what you can point to. When the reviewer passes the notes, feed them to the blog with '
            + 'blog_feed and ask blog_draft for the draft. Never publish.' },
        hands: { tools: [
            { tool: 'ov:blog.blog_feed', mode: 'ask', note: 'blog_feed, to give your blog the checked notes' },
            { tool: 'ov:blog.blog_draft', mode: 'ask', note: 'blog_draft, to have your blog write a draft from them, never publishing it' },
        ] },
        places: { order: ['none'] },
        rules: { level: 'ask', budget: { run_usd: 0.25, run_seconds: 600, run_steps: 40 }, who: { may: 'owner' } },
        when: [{ kind: 'manual' }],
        makes: { answer: ['post'] },
    };
    const play = {
        id: 'blog-post', version: 1, name: 'Blog post',
        summary: 'A writer turns your topic into notes for a post, a reviewer on another model family checks them, and the blog makes a draft you review and publish.',
        roles: [
            { id: 'writer', name: 'Writer', does: 'Write the notes for the post from the form, then file them as a draft once they pass.', model: 'same', agent: blueprints.ref(blueprint) },
            { id: 'reviewer', name: 'Reviewer', does: 'Check the writer\'s notes against the bar. Pass them, or say what to fix.', model: 'other-family' },
        ],
        phases: [
            { id: 'write', name: 'Write', roles: ['writer'] },
            { id: 'check', name: 'Check', roles: ['reviewer'] },
            { id: 'file', name: 'File the draft', roles: ['writer'] },
        ],
        checks: [{ by: 'reviewer', of: 'writer', bar: 'On the topic asked, at the length asked; every fact comes from the person or a link it names; nothing invented, nothing that posts.' }],
        stop: { when: 'done' },
        budget: { split: { writer: 0.7, reviewer: 0.3 } },
        visibility: 'public',
        author: { type: 'service', id: 'run' },
    };
    const destination = {
        site: 'blog', name: 'OpenVibe.Blog', tool: 'ov:blog.blog_draft',
        lands: 'A draft on your blog, marked as written with AI. Nothing is published until you read it there and publish it.',
        needs: 'A blog of your own on OpenVibe.Blog, and read and write in OpenVibe Blog given to the agent on the Apps page.',
    };
    return { play, blueprint, destination };
}

/** The creation workflows Run offers; listed() keeps only those that pass review(). */
const WORKFLOWS = [blogPost];
const listed = () => WORKFLOWS.map((make) => make()).filter((w) => review(w).ok);

module.exports = { review, listed, blogPost };
