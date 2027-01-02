'use strict';
// Exercise the real signed Events consumer and Postgres wait against isolated synthetic jobs.
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/app');
const { testDb } = require('./helpers/db');
const store = require('../server/jobs/store');

(async () => {
    const d = await testDb();
    const secret = 's'.repeat(40);
    const topic = 'media.object.ready';
    const t = await boot({ db: d.db, env: { OV_OAUTH_CLIENT_SECRET: 'run-test-secret', RUN_EVENTS_SECRET: secret, RUN_JOB_WAIT_TOPICS: topic },
        appOpts: { accountData: require('../server/account-data').create({ db: d.db }) } });
    try {
        const project = ids.newId('project');
        const wait = { topic, filter: { 'payload.label': 'ready' } };
        const submit = (key, waits_for = wait, extra = {}) => t.call('POST', '/api/v1/jobs', {
            project, cap: ['run.job.submit'], key, body: t.request({ waits_for, ttl_ms: 60000, ...extra }),
        });
        const event = (label) => ({ event: { event_type: topic, event_id: ids.newId('event'), timestamp: new Date().toISOString(), payload: { label } } });
        const post = (body, signed = true) => t.call('POST', '/internal/events', { body, token: null,
            headers: signed ? signDeliveryHeaders(JSON.stringify(body), secret) : {} });
        const row = (id) => store.get(d.db, id);
        const created = async (key) => {
            const r = await submit(key);
            assert.equal(r.status, 201, r.text);
            const id = r.json.job.id;
            assert.match((await row(id)).held_by_wait || '', /^wai_/);
            return id;
        };
        const now = () => Date.now() + t.clock.offset;
        const sent = [];
        const membership = require('../server/network').createProjectMembership(t.config, { now });
        const poller = require('../server/jobs/poller').createPoller({
            config: t.config, db: d.db, membership, store, events: t.runEvents, stream: t.stream, now,
            bot: { enabled: true, send: async ({ job }) => { sent.push(job); return { sent: true, created: true }; },
                state: async () => null, cancel: async () => ({}) },
            placement: { choose: async () => ({ kind: 'node', node_id: 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2X', provider: null, region: 'eu-west' }) },
            startWaits: require('../server/jobs/start-waits').createStartSweep({ config: t.config, db: d.db, now }),
        });
        await check('exact approved topic holds once; only a verified, matching event releases it', async () => {
            const id = await created('event:one');
            const held = (await row(id)).held_by_wait;
            assert.equal((await submit('event:one')).json.job.id, id);
            assert.equal((await submit('event:one', { topic })).status, 409);
            assert.equal((await post(event('ready'), false)).status, 401);
            assert.equal((await post(event('other'))).status, 200);
            assert.equal((await row(id)).held_by_wait, held);
            await poller.tick();
            assert.equal(sent.length, 0);
            const body = event('ready');
            assert.equal((await post(body)).json.outcome, 'woken');
            const released = await row(id);
            assert.equal(released.held_by_wait, null);
            assert.equal(released.state, 'queued');
            assert.equal(store.frameOf(released.job).waits_for, undefined);
            assert.equal(JSON.stringify(released.job.args).includes('ready'), false);
            assert.equal((await post(body)).json.outcome, 'unmatched');
        });
        await check('refuses other topics, time plus topic, and a short TTL; removing approval prevents a wake', async () => {
            assert.equal((await submit('event:other', { topic: 'media.other' })).json.code, 'run.job.wait_topic_not_approved');
            assert.equal((await submit('event:account', { topic: 'network.account.deleted' })).status, 400);
            assert.equal((await submit('event:time', wait, { starts_at: new Date().toISOString() })).status, 400);
            assert.equal((await submit('event:short', wait, { ttl_ms: 59999 })).status, 400);
            const id = await created('event:two');
            t.config.events.waitTopics = [];
            assert.equal((await submit('event:disabled')).json.code, 'run.job.waits_for_off');
            assert.equal((await post(event('ready'))).json.outcome, 'ignored:type');
            assert.ok((await row(id)).held_by_wait);
            t.config.events.waitTopics = [topic];
            await store.cancel(d.db, id, project, Date.now());
            assert.equal((await post(event('ready'))).json.outcome, 'unmatched');
            assert.equal((await row(id)).state, 'cancelled');
        });
        await check('a delegated requester losing membership while held cannot place the job', async () => {
            const subject = ids.newId('user');
            t.network.members.set(project + ' ' + subject, { role: 'admin' });
            const answer = await t.call('POST', '/api/v1/jobs', { key: 'event:role', sub: 'svc:watch',
                headers: { 'X-OV-Subject': subject, 'X-OV-Project': project },
                body: t.request({ waits_for: wait }) });
            assert.equal(answer.status, 201, answer.text);
            assert.equal((await membership.allows(project, subject)).ok, true);
            t.network.members.delete(project + ' ' + subject);
            assert.equal((await post(event('ready'))).json.outcome, 'woken');
            t.clock.offset += 10000;
            await poller.tick();
            const removed = await row(answer.json.job.id);
            assert.equal(removed.error_code, 'run.job.requester_unconfirmed');
            assert.equal(removed.state, 'failed');
            assert.equal(sent.length, 1);
        });
        await check('only remaining TTL travels; an unmatched job expires naming the topic', async () => {
            const id = await created('event:ttl');
            t.clock.offset += 10000;
            await poller.tick();
            assert.equal(sent.length, 1);
            assert.ok(sent[0].ttl_ms > 0 && sent[0].ttl_ms <= 50000);
            assert.equal(sent[0].waits_for, undefined);
            t.clock.offset += 50000;
            await poller.tick();
            const expired = await row(id);
            assert.equal(expired.state, 'expired');
            assert.equal(expired.error_code, 'run.job.ttl');
            assert.ok(expired.error_detail.includes(topic));
            assert.equal(sent.length, 1);
        });
    } finally { await t.close(); await d.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
