'use strict';
/**
 * A person's own creation workflow (plan new 337, server/plays/submissions.js): they send a play, blueprint and
 * destination to POST /api/v1/workflows/submissions, get back the same review() OpenVibe's own workflows pass, and
 * GET lists theirs that pass. Off unless RUN_WORKFLOW_SUBMISSIONS is on.
 *
 *   node test/workflow-submissions.test.js
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const create = require('../server/plays/create');
const { PAGE_ROWS } = require('../server/plays/submissions');

const PATH = '/api/v1/workflows/submissions';
const CAPS = ['run.job.submit', 'run.job.read'];

/** OpenVibe's Blog post workflow, rewritten as a person's own: their ids, their name as author. */
function mine(person, over = {}) {
    const w = create.blogPost();
    const you = { type: 'user', id: person };
    w.play = { ...w.play, id: 'my-blog-post', version: 1, author: you, ...(over.play || {}) };
    w.blueprint = { ...w.blueprint, id: 'bp_my-blog-post', author: you, ...(over.blueprint || {}) };
    w.play.roles = w.play.roles.map((r) => (r.agent ? { ...r, agent: `${w.blueprint.id}@${w.blueprint.version}` } : r));
    w.destination = { ...w.destination, ...(over.destination || {}) };
    return w;
}

async function rows(t, subject) {
    return t.db.many('SELECT * FROM run_workflow_submissions WHERE subject = $1 ORDER BY play_version', [subject]);
}

async function closed() {
    // Workflow starts on: the two switches are separate, so starting a listed workflow never opens sending your own.
    const t = await boot({ env: { OV_OAUTH_CLIENT_SECRET: 'run-test-secret', RUN_WORKFLOW_STARTS: 'on' } });
    try {
        const P = ids.newId('project');
        const ada = ids.newId('user');
        t.network.members.set(`${P} ${ada}`, { role: 'owner' });
        const as = { token: t.network.signService({ sub: 'svc:studio', cap: CAPS }), headers: { 'X-OV-Subject': ada, 'X-OV-Project': P } };
        await check('off by default: sending or listing is 404 and keeps nothing', async () => {
            assert.deepStrictEqual(t.app.locals.config.workflows, { starts: true, submissions: false });
            const r = await t.call('POST', PATH, { body: mine(ada), ...as });
            assert.strictEqual(r.status, 404, r.text);
            assert.strictEqual(r.json.code, 'run.workflow_submissions_closed');
            assert.strictEqual((await t.call('GET', PATH, as)).status, 404);
            assert.deepStrictEqual(await rows(t, ada), []);
        });
    } finally { await t.close(); }
}

async function open() {
    const t = await boot({ env: { OV_OAUTH_CLIENT_SECRET: 'run-test-secret', RUN_WORKFLOW_SUBMISSIONS: 'on' } });
    try {
        const P = ids.newId('project');
        const Q = ids.newId('project');
        const ada = ids.newId('user');
        const bo = ids.newId('user');
        t.network.members.set(`${P} ${ada}`, { role: 'owner' });
        t.network.members.set(`${Q} ${ada}`, { role: 'owner' });
        t.network.members.set(`${P} ${bo}`, { role: 'admin' });
        const as = (subject, project, sub = 'svc:studio') => ({
            token: t.network.signService({ sub, cap: CAPS }), headers: { 'X-OV-Subject': subject, 'X-OV-Project': project },
        });

        await check('a person\'s own workflow that passes review answers 201 with the review, and is listed to them', async () => {
            const w = mine(ada);
            const r = await t.call('POST', PATH, { body: w, ...as(ada, P) });
            assert.strictEqual(r.status, 201, r.text);
            assert.deepStrictEqual(r.json.review, { ok: true, errors: [] });
            assert.strictEqual(r.json.created, true);
            assert.deepStrictEqual(r.json.workflow.play, w.play);
            const l = await t.call('GET', PATH, as(ada, P));
            assert.strictEqual(l.status, 200, l.text);
            assert.deepStrictEqual(l.json.workflows.map((x) => [x.play.id, x.play.version, x.blueprint.id, x.destination.tool]),
                [['my-blog-post', 1, 'bp_my-blog-post', 'ov:blog.blog_draft']]);
            assert.match(l.json.workflows[0].submitted_at, /^\d{4}-\d\d-\d\dT/);
            assert.strictEqual(l.json.next_cursor, null);
        });

        await check('the same workflow again, twice at once, answers the first one with 200 and keeps one row', async () => {
            const w = mine(ada, { play: { version: 2 } });
            const both = await Promise.all([1, 2].map(() => t.call('POST', PATH, { body: w, ...as(ada, P) })));
            assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 201], both.map((r) => r.text).join('\n'));
            const again = await t.call('POST', PATH, { body: JSON.parse(JSON.stringify(w)), ...as(ada, P) });
            assert.strictEqual(again.status, 200, again.text);
            assert.strictEqual(again.json.created, false);
            assert.deepStrictEqual((await rows(t, ada)).map((x) => x.play_version), [1, 2]);
        });

        await check('other documents under a version already kept are 409; the next version is new', async () => {
            const w = mine(ada, { destination: { lands: 'A draft on your blog, for you to read first.' } });
            const r = await t.call('POST', PATH, { body: w, ...as(ada, P) });
            assert.strictEqual(r.status, 409, r.text);
            assert.strictEqual(r.json.code, 'run.workflow_version_taken');
            const kept = (await rows(t, ada))[0].documents.destination.lands;
            assert.strictEqual(kept, create.blogPost().destination.lands);
            const next = await t.call('POST', PATH, { body: mine(ada, { play: { version: 3 }, destination: w.destination }), ...as(ada, P) });
            assert.strictEqual(next.status, 201, next.text);
        });

        await check('a workflow that fails review answers 422 with review()\'s own result, and nothing is kept', async () => {
            const before = (await rows(t, ada)).length;
            const noCheck = mine(ada, { play: { id: 'unchecked', checks: [] } });
            const noAsk = mine(ada, { play: { id: 'no-ask' } });
            noAsk.blueprint.hands = { tools: noAsk.blueprint.hands.tools.map((x) => ({ ...x, mode: 'allow' })) };
            const elsewhere = mine(ada, { play: { id: 'elsewhere' }, destination: { site: 'wiki' } });
            for (const w of [noCheck, noAsk, elsewhere, mine(ada, { play: { id: 'broken', roles: [] } })]) {
                const r = await t.call('POST', PATH, { body: w, ...as(ada, P) });
                assert.strictEqual(r.status, 422, r.text);
                assert.strictEqual(r.json.code, 'run.workflow_review_failed');
                const expected = create.review(w);
                assert.strictEqual(expected.ok, false);
                assert.deepStrictEqual(r.json.review, expected);
            }
            assert.strictEqual((await rows(t, ada)).length, before);
        });

        await check('both documents name the person as author: OpenVibe\'s name or another person\'s is refused', async () => {
            for (const author of [{ type: 'service', id: 'run' }, { type: 'user', id: bo }]) {
                for (const part of ['play', 'blueprint']) {
                    const w = mine(ada, { play: { id: 'claimed' } });
                    w[part] = { ...w[part], author };
                    const r = await t.call('POST', PATH, { body: w, ...as(ada, P) });
                    assert.strictEqual(r.status, 422, r.text);
                    assert.strictEqual(r.json.code, 'run.workflow_not_yours');
                }
            }
            const w = mine(ada, { play: { id: 'claimed' } });
            delete w.play.author;
            assert.strictEqual((await t.call('POST', PATH, { body: w, ...as(ada, P) })).json.code, 'run.workflow_not_yours');
        });

        await check('the ids of Run\'s own workflows are taken, so a person\'s is never shown as OpenVibe\'s', async () => {
            const official = create.blogPost();
            for (const w of [mine(ada, { play: { id: official.play.id } }), mine(ada, { play: { id: 'race' } }), mine(ada, { play: { id: 'copy' }, blueprint: { id: official.blueprint.id } })]) {
                const r = await t.call('POST', PATH, { body: w, ...as(ada, P) });
                assert.strictEqual(r.status, 409, r.text);
                assert.strictEqual(r.json.code, 'run.workflow_id_taken');
            }
        });

        await check('a bad shape is refused before review: unknown fields, a loose destination, no version, too big', async () => {
            const w = mine(ada, { play: { id: 'shape' } });
            const noVersion = mine(ada, { play: { id: 'shape' } });
            delete noVersion.play.version;
            const cases = [
                [{ ...w, extra: 1 }, 400], [{ play: w.play, blueprint: w.blueprint }, 400], [[w], 400],
                [{ ...w, destination: { ...w.destination, url: 'https://x.test' } }, 400],
                [{ ...w, destination: { ...w.destination, lands: 7 } }, 400],
                [noVersion, 422],
                // Past the play_version column (a Postgres integer): refused as input, never a 500 from the insert.
                [mine(ada, { play: { id: 'shape', version: 2 ** 31 } }), 422], [mine(ada, { play: { id: 'shape', version: 1e20 } }), 422],
                [{ ...w, destination: { ...w.destination, needs: 'x'.repeat(500) }, play: { ...w.play, summary: 'y'.repeat(70 * 1024) } }, 413],
            ];
            for (const [body, status] of cases) {
                const r = await t.call('POST', PATH, { body, ...as(ada, P) });
                assert.strictEqual(r.status, status, `${status}: ${r.text.slice(0, 300)}`);
            }
            assert.deepStrictEqual((await rows(t, ada)).filter((x) => x.play_id === 'shape'), []);
        });

        await check('only the person, through the same project and service, sees theirs; a service for itself is 403', async () => {
            for (const who of [as(bo, P), as(ada, Q), as(ada, P, 'svc:other')]) {
                const l = await t.call('GET', PATH, who);
                assert.strictEqual(l.status, 200, l.text);
                assert.deepStrictEqual(l.json.workflows, []);
            }
            const self = { token: t.network.signService({ sub: 'svc:studio', cap: CAPS, project_id: P }) };
            const r = await t.call('POST', PATH, { body: mine(ada, { play: { id: 'self' } }), ...self });
            assert.strictEqual(r.status, 403, r.text);
            assert.strictEqual(r.json.code, 'run.workflow_person_required');
            assert.strictEqual((await t.call('GET', PATH, self)).status, 403);
            const noCap = await t.call('POST', PATH, { body: mine(ada), token: t.network.signService({ sub: 'svc:studio', cap: ['run.job.read'] }), headers: as(ada, P).headers });
            assert.strictEqual(noCap.status, 403, noCap.text);
        });

        await check('a kept workflow that fails today\'s review is no longer listed', async () => {
            // Kept beside the person's others (the same project and service), as if an older, looser review had passed it.
            const { via } = (await rows(t, ada))[0];
            const old = mine(ada, { play: { id: 'older', checks: [] } });
            await t.db.query(`INSERT INTO run_workflow_submissions (project_id, subject, via, play_id, play_version, documents, digest, created_at)
                VALUES ($1, $2, $3, 'older', 1, $4, 'x', 1)`, [P, ada, via, JSON.stringify(old)]);
            assert.strictEqual(create.review(old).ok, false);
            const l = await t.call('GET', PATH, as(ada, P));
            assert.strictEqual(l.status, 200, l.text);
            assert.deepStrictEqual(l.json.workflows.map((x) => `${x.play.id}@${x.play.version}`).sort(), ['my-blog-post@1', 'my-blog-post@2', 'my-blog-post@3']);
        });

        await check('GET pages past a full page, and past rows that fail today\'s review, to the oldest that passes', async () => {
            // A person of their own, so the pages hold only theirs: the oldest sent through the API, 200 newer after it.
            const cy = ids.newId('user');
            t.network.members.set(`${P} ${cy}`, { role: 'owner' });
            const first = await t.call('POST', PATH, { body: mine(cy), ...as(cy, P) });
            assert.strictEqual(first.status, 201, first.text);
            const [{ via, created_at: at }] = await rows(t, cy);
            const values = [];
            const params = [P, cy, via];
            for (let v = 2; v <= PAGE_ROWS + 1; v += 1) {
                params.push(v, JSON.stringify(mine(cy, { play: { version: v } })), Number(at) + v);
                const n = params.length;
                values.push(`($1, $2, $3, 'my-blog-post', $${n - 2}, $${n - 1}, 'x', $${n})`);
            }
            await t.db.query(`INSERT INTO run_workflow_submissions (project_id, subject, via, play_id, play_version, documents, digest, created_at)
                VALUES ${values.join(', ')}`, params);
            const walk = async () => {
                const pages = [];
                let cursor = null;
                do {
                    const l = await t.call('GET', cursor ? `${PATH}?cursor=${encodeURIComponent(cursor)}` : PATH, as(cy, P));
                    assert.strictEqual(l.status, 200, l.text);
                    pages.push(l.json.workflows.map((x) => x.play.version));
                    cursor = l.json.next_cursor;
                    assert.ok(pages.length <= 3, 'the cursor ends');
                } while (cursor);
                return pages;
            };
            const all = await walk();
            assert.deepStrictEqual(all.map((p) => p.length), [PAGE_ROWS, 1]);
            assert.deepStrictEqual(all.flat(), Array.from({ length: PAGE_ROWS + 1 }, (_, i) => PAGE_ROWS + 1 - i));

            // The newest 200 fail today's review: the first page lists none, and its cursor still leads to the oldest.
            await t.db.query(`UPDATE run_workflow_submissions SET documents = jsonb_set(documents, '{play,checks}', '[]'::jsonb)
                WHERE subject = $1 AND play_version > 1`, [cy]);
            assert.deepStrictEqual(await walk(), [[], [1]]);

            for (const bad of ['nope', Buffer.from('[1,"x"]').toString('base64url'), Buffer.from('[1,"x",0]').toString('base64url')]) {
                const r = await t.call('GET', `${PATH}?cursor=${bad}`, as(cy, P));
                assert.strictEqual(r.status, 422, r.text);
                assert.strictEqual(r.json.code, 'run.invalid_input');
            }
            assert.strictEqual((await t.call('GET', `${PATH}?cursor=a&cursor=b`, as(cy, P))).status, 422);
            assert.strictEqual((await t.call('GET', `${PATH}?limit=5`, as(cy, P))).status, 400);
        });

        await check('switched off while running: the next send and list are 404 and keep nothing', async () => {
            t.app.locals.config.workflows.submissions = false;
            const r = await t.call('POST', PATH, { body: mine(ada, { play: { id: 'late' } }), ...as(ada, P) });
            assert.strictEqual(r.status, 404, r.text);
            assert.strictEqual((await t.call('GET', PATH, as(ada, P))).status, 404);
            assert.deepStrictEqual((await rows(t, ada)).filter((x) => x.play_id === 'late'), []);
        });
    } finally { await t.close(); }
}

(async () => { await closed(); await open(); done(); })().catch((e) => { console.error(e); process.exit(1); });
