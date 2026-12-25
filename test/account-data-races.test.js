'use strict';
/**
 * ADR-033: a race's prompt is what the person sent, kept on the race (run_races) beside the child jobs that carry it in
 * their args. Deleting the account removes the race with the person, as the ended children lose their args
 * (server/jobs/args-end.js); the export carries it. Someone else's race is untouched.
 *
 *   node test/account-data-races.test.js
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { create } = require('../server/account-data');

const { ids } = contracts;

async function checks(t) {
    const P = ids.newId('project');
    const ada = ids.newId('user');
    const bo = ids.newId('user');
    t.network.members.set(`${P} ${ada}`, { role: 'admin' });
    t.network.members.set(`${P} ${bo}`, { role: 'owner' });
    const as = (subject) => ({
        token: t.network.signService({ sub: 'svc:compare', cap: ['run.job.submit', 'run.job.read'] }),
        headers: { 'X-OV-Subject': subject, 'X-OV-Project': P },
    });
    const body = (prompt) => ({ prompt, kind: 'chat', entrants: ['model:gpt-5-mini', 'model:glm-5.3'], budget: { usd: 0.2, wall_ms: 60_000, cpu_ms: 60_000, mem_bytes: 268_435_456 } });
    const race = (id) => t.db.maybe('SELECT * FROM run_races WHERE id = $1', [id]);

    await check("deleting the account removes the person's races and their prompt; someone else's stays", async () => {
        const mine = await t.call('POST', '/api/v1/races', { body: body('my own private words'), ...as(ada) });
        assert.strictEqual(mine.status, 201, mine.text);
        const his = await t.call('POST', '/api/v1/races', { body: body("Bo's words"), ...as(bo) });
        assert.strictEqual(his.status, 201, his.text);
        const children = mine.json.sides.map((s) => s.run_id);
        for (const id of children) await t.db.exec("UPDATE run_jobs SET state = 'succeeded', finished_ms = $2 WHERE id = $1", [id, Date.now()]);

        const accountData = create({ db: t.db, log: { log() {}, warn() {}, error() {} } });
        const part = await accountData.exportPart(ada);
        const file = part.files.find((f) => f.name === 'races.json');
        assert.ok(file, `the export carries the person's races: ${part.files.map((f) => f.name).join(', ')}`);
        assert.ok(JSON.stringify(file.content).includes('my own private words'), 'with the prompt they sent');
        assert.ok(!JSON.stringify(file.content).includes("Bo's words"), "and not someone else's");

        const counts = await accountData.erase([ada]);
        assert.strictEqual(counts.erased.run_races, 1, JSON.stringify(counts));
        assert.strictEqual(await race(mine.json.id), null, 'the race and its prompt left with the person');
        const left = await t.db.many("SELECT id FROM run_races WHERE prompt = 'my own private words' OR requester = $1", [`user:${ada}`]);
        assert.deepStrictEqual(left, [], 'nothing of it is kept under another name');
        for (const id of children) {
            const row = await t.db.maybe('SELECT requester, job FROM run_jobs WHERE id = $1', [id]);
            assert.strictEqual(row.requester, 'user:deleted');
            assert.deepStrictEqual(row.job.args, {}, 'the ended child lost the prompt too');
        }
        const gone = await t.call('GET', `/api/v1/races/${mine.json.id}`, as(ada));
        assert.strictEqual(gone.status, 404, gone.text);

        assert.strictEqual((await race(his.json.id)).prompt, "Bo's words", "Bo's race is his");
        const read = await t.call('GET', `/api/v1/races/${his.json.id}`, as(bo));
        assert.strictEqual(read.status, 200, read.text);
        assert.strictEqual((await accountData.erase([ada])).erased.run_races || 0, 0, 'a repeat erases nothing more');
    });
}

async function main() {
    const t = await boot({
        env: { OV_OAUTH_CLIENT_SECRET: 'run-test-secret', RUN_RACE_ENTRANTS: 'model:gpt-5-mini,model:glm-5.3' },
        appOpts: { bench: { enabled: true, note: 'test bench', async record(match) { return { created: true, match }; }, status: () => ({ enabled: true }) } },
    });
    try { await checks(t); } finally { await t.close(); }
    done();
}

main().catch((e) => { console.error(e); process.exit(1); });
