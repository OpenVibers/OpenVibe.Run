'use strict';
/**
 * Drain before an update (server/drain.js; Agent Systems plan II.21 "Update and rollback"): while the operator's flag
 * file exists, Run admits no new session, job or race, and everything already admitted carries on. Off by default.
 *
 *   node test/drain.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const contracts = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');
const { loadConfig } = require('../server/config');

async function main() {
    const flag = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'run-drain-')), 'drain');
    const t = await boot({ env: { RUN_DRAIN_FILE: flag } });
    const project = contracts.ids.newId('project');
    const submit = () => t.call('POST', '/api/v1/jobs', { body: t.request(), cap: ['run.job.submit'], project, sub: 'svc:builder' });
    const asPerson = { token: t.network.signUser() };
    try {
        await check('off by default: no RUN_DRAIN_FILE means no drain path at all', async () => {
            assert.strictEqual(loadConfig({ NODE_ENV: 'test' }).drain.file, null);
            const health = await t.call('GET', '/api/health', { token: null });
            assert.strictEqual(health.json.draining, false);
        });

        let held;
        await check('no flag file: a job is admitted as usual', async () => {
            const r = await submit();
            assert.strictEqual(r.status, 201, r.text);
            held = r.json.job.id;
        });

        await check('flag file present: new jobs, sessions and races answer 503 run.draining with Retry-After', async () => {
            fs.writeFileSync(flag, '');
            const job = await submit();
            assert.strictEqual(job.status, 503, job.text);
            assert.strictEqual(job.json.code, 'run.draining');
            assert.strictEqual(job.headers.get('retry-after'), '60');
            assert.match(job.headers.get('content-type'), /application\/problem\+json/);
            const session = await t.call('POST', '/api/v1/sessions', { ...asPerson, body: { kind: 'browser' } });
            assert.strictEqual(session.status, 503, session.text);
            assert.strictEqual(session.json.code, 'run.draining');
            const race = await t.call('POST', '/api/v1/races', { body: {}, cap: ['run.job.submit'], project, sub: 'svc:builder' });
            assert.strictEqual(race.status, 503, race.text);
            const health = await t.call('GET', '/api/health', { token: null });
            assert.strictEqual(health.json.draining, true);
        });

        await check('while draining, admitted work carries on: it is read, listed and cancelled as before', async () => {
            const read = await t.call('GET', `/api/v1/jobs/${held}`, { cap: ['run.job.read'], project, sub: 'svc:builder' });
            assert.strictEqual(read.status, 200, read.text);
            const sessions = await t.call('GET', '/api/v1/sessions', asPerson);
            assert.strictEqual(sessions.status, 200, sessions.text);
            const cancel = await t.call('POST', `/api/v1/jobs/${held}/cancel`, { cap: ['run.job.cancel'], project, sub: 'svc:builder' });
            assert.strictEqual(cancel.status, 200, cancel.text);
            assert.strictEqual(cancel.json.state, 'cancelled');
        });

        await check('flag file removed: work is admitted again, with no restart', async () => {
            fs.unlinkSync(flag);
            const r = await submit();
            assert.strictEqual(r.status, 201, r.text);
            const health = await t.call('GET', '/api/health', { token: null });
            assert.strictEqual(health.json.draining, false);
        });
    } finally {
        await t.close();
    }
    done();
}

main().catch((e) => { console.error(e); process.exit(1); });
