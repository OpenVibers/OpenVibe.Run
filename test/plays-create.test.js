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
