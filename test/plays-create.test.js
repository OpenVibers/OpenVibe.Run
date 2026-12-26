'use strict';
/**
 * Creation workflows (plan new 337): review() is the one path to the list, and it does not read the author. The
 * official Blog post workflow passes it; the same workflow written by a person passes it the same way; and a
 * workflow without a form, without a check by another model family, or whose tool writes to a site without asking
 * fails it, whoever wrote it, and is not listed.
 */
const assert = require('assert');
const { check, done } = require('./helpers/app');
const create = require('../server/plays/create');
const { plays } = require('../server/plays');
const rules = require('openvibe-sdk/agents/rules');
const blueprints = require('openvibe-sdk/agents/blueprint');

const asUser = (w) => {
    const c = JSON.parse(JSON.stringify(w));
    c.blueprint.author = { type: 'user', id: 'usr_01JFAKEAUTHOR0000000000000' };
    c.play.author = { type: 'user', id: 'usr_01JFAKEAUTHOR0000000000000' };
    return c;
};
const broken = {
    'no form': (w) => { w.blueprint.inputs = []; w.blueprint.knows.instructions = 'Write a post.'; },
    'no other-family check': (w) => { w.play.roles[1].model = 'same'; },
    'no check at all': (w) => { delete w.play.checks; },
    'a destination tool that does not ask': (w) => { w.blueprint.hands.tools[1].mode = 'allow'; },
    'a destination on another site': (w) => { w.destination.site = 'wiki'; },
    'a draft version': (w) => { w.blueprint.state = 'draft'; delete w.blueprint.published_at; },
    'a play that runs another blueprint': (w) => { w.play.roles[0].agent = 'bp_someone-else@1'; },
    // Each of these passed review before, yet the SDK's rules let the blog be written without asking, or nobody else checked the work.
    'a later entry that allows the destination tool': (w) => { w.blueprint.hands.tools.push({ tool: 'ov:blog.blog_draft', mode: 'allow' }); },
    'level full, so a scheduled run writes without asking': (w) => { w.blueprint.rules.level = 'full'; w.blueprint.when = [{ kind: 'schedule', cron: '0 9 * * *' }]; },
    'level approve-for-me, so an unattended run writes without asking': (w) => { w.blueprint.rules.level = 'approve-for-me'; },
    'another tool of that site that does not ask': (w) => { w.blueprint.hands.tools[0].mode = 'allow'; },
    'a role that checks its own work': (w) => { w.play.roles[0].model = 'other-family'; w.play.checks = [{ by: 'writer', of: 'writer', bar: 'Good.' }]; },
    'a blank bar': (w) => { w.play.checks[0].bar = '   '; },
    'a check that runs before the work': (w) => { w.play.phases = [{ id: 'check', roles: ['reviewer'] }, { id: 'write', roles: ['writer'] }]; },
    'another role runs an agent review never saw': (w) => { w.play.roles[1].agent = 'bp_unreviewed@1'; },
    'a team of blueprints review never saw': (w) => { w.blueprint.team = { play: 'helpers', roles: { helper: 'bp_unreviewed@1' } }; },
    // These passed review too: the rules keep the last entry of a tool named twice, a runner the first; and only the
    // first role running the blueprint was checked.
    'the destination tool named twice, allowed first': (w) => { w.blueprint.hands.tools.splice(1, 0, { tool: 'ov:blog.blog_draft', mode: 'allow' }); },
    'another tool of that site named twice, allowed first': (w) => { w.blueprint.hands.tools.unshift({ tool: 'ov:blog.blog_feed', mode: 'allow' }); },
    'a second role runs the blueprint after the check, unchecked': (w) => {
        w.play.roles.push({ id: 'ghost', does: 'Write the post again and file it.', model: 'same', agent: w.play.roles[0].agent });
        w.play.phases.push({ id: 'ghost', roles: ['ghost'] });
        w.play.budget = { split: { writer: 0.5, reviewer: 0.3, ghost: 0.2 } };
    },
};

(async () => {
    await check('the official Blog post workflow passes review and is listed after the race', async () => {
        const w = create.blogPost();
        assert.deepStrictEqual(create.review(w), { ok: true, errors: [] });
        assert.deepStrictEqual(plays().map((p) => p.id), ['race', 'blog-post']);
        assert.deepStrictEqual(create.listed().map((x) => x.play), [w.play]);
    });

    await check('the same workflow written by a person passes the same review', async () => {
        assert.deepStrictEqual(create.review(asUser(create.blogPost())), { ok: true, errors: [] });
    });

    for (const [name, spoil] of Object.entries(broken)) {
        await check(`${name}: fails review the same way for OpenVibe and for a person`, async () => {
            const official = create.blogPost();
            spoil(official);
            const mine = asUser(official);
            const a = create.review(official);
            const b = create.review(mine);
            assert.strictEqual(a.ok, false, JSON.stringify(a));
            assert.ok(a.errors.length > 0);
            assert.deepStrictEqual(b, a, 'the author changes nothing');
        });
    }

    await check('the official workflow asks before every write to the blog, attended or not, as the SDK decides it; the loopholes would not', async () => {
        const decide = (w, attended) => rules.decide(rules.fromBlueprint(w.blueprint), { action: 'ov:blog.blog_draft' }, { attended, level: w.blueprint.rules.level }).effect;
        const official = create.blogPost();
        assert.deepStrictEqual([decide(official, true), decide(official, false)], ['ask', 'deny']);
        for (const name of ['a later entry that allows the destination tool', 'level full, so a scheduled run writes without asking']) {
            const w = create.blogPost();
            broken[name](w);
            assert.ok([decide(w, true), decide(w, false)].includes('allow'), `${name}: the SDK lets it write without asking`);
        }
    });

    await check('a tool named twice, allowed first: the rules say ask, yet the SDK tells the person it does not ask, so review refuses it', async () => {
        const w = create.blogPost();
        broken['the destination tool named twice, allowed first'](w);
        assert.deepStrictEqual([true, false].map((attended) => rules.decide(rules.fromBlueprint(w.blueprint), { action: 'ov:blog.blog_draft' }, { attended, level: 'ask' }).effect), ['ask', 'deny'], 'the last entry wins in the rules');
        assert.ok(blueprints.asks(w.blueprint).some((a) => a.key === 'hands:ov:blog.blog_draft' && !a.ask), 'what the person agrees to: it writes without asking');
        assert.ok(create.review(w).errors.some((e) => e.at === '/destination/tool'), JSON.stringify(create.review(w).errors));
    });

    await check('every role that runs the blueprint is checked, whatever order the roles are in', async () => {
        for (const first of [false, true]) {
            const w = create.blogPost();
            broken['a second role runs the blueprint after the check, unchecked'](w);
            if (first) w.play.roles.reverse();
            const r = create.review(w);
            assert.strictEqual(r.ok, false, `roles ${w.play.roles.map((x) => x.id)}: ${JSON.stringify(r)}`);
            assert.ok(r.errors.some((e) => e.at === '/play/checks' && /ghost/.test(e.why)), JSON.stringify(r.errors));
        }
        const w = create.blogPost();
        broken['a second role runs the blueprint after the check, unchecked'](w);
        w.play.checks.push({ by: 'reviewer', of: 'ghost', bar: w.play.checks[0].bar });
        w.play.phases.push({ id: 'check-again', roles: ['reviewer'] });
        assert.deepStrictEqual(create.review(w), { ok: true, errors: [] }, 'checked after its work, it passes');
    });

    await check('a workflow that is not a valid document fails review with where and why', async () => {
        const w = create.blogPost();
        w.blueprint.hands.tools.push({ tool: 'shell', mode: 'allow' });
        const r = create.review(w);
        assert.strictEqual(r.ok, false);
        assert.ok(r.errors.every((e) => e.at.startsWith('/blueprint') && e.why), JSON.stringify(r.errors));
        assert.strictEqual(create.review(null).ok, false);
    });
    done();
})().catch((e) => { console.error(e); process.exit(1); });
