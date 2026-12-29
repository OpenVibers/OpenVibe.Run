'use strict';
const assert = require('node:assert/strict');
const contracts = require('openvibe-contracts');
const { createJobStream } = require('../server/jobs/stream');
const { check, done } = require('./helpers/app');

const makeStream = (ringBytes = 1024 * 1024) => createJobStream({ config: { stream: { ringBytes, maxPerJob: 4 } } });

(async () => {
    await check('a large stdout burst reaches subscribers and replay without truncation', () => {
        const stream = makeStream();
        const id = contracts.ids.newId('job');
        const seen = [];
        stream.subscribe(id, { onEvent: (e) => seen.push(e) });
        const text = 'x'.repeat(200_000);
        stream.output(id, text);
        const received = seen.map((e) => e.chunk).join('');
        assert.equal(received.length, text.length);
        assert.equal(received, text);
        assert.equal(stream.snapshot(id).output, text);
        seen.forEach((e, i) => {
            assert.equal(e.seq, i + 1);
            assert.ok(e.chunk.length <= 65536);
            assert.ok(contracts.validate('run.job-stream-event@1', e).valid);
        });
        stream.state(id, 'succeeded');
        const count = seen.length;
        assert.equal(stream.output(id, 'late'), null);
        assert.equal(seen.length, count);
        assert.equal(seen.at(-1).type, 'end');
        stream.close();
    });

    await check('output chunk boundaries preserve Unicode, while the replay window stays bounded', () => {
        const stream = makeStream(140_000);
        const id = contracts.ids.newId('job');
        const seen = [];
        stream.subscribe(id, { onEvent: (e) => seen.push(e) });
        const text = 'x'.repeat(65535) + '😀' + 'y'.repeat(200_000);
        stream.output(id, text);
        assert.equal(seen.map((e) => e.chunk).join('').length, text.length);
        assert.equal(seen.map((e) => Buffer.from(e.chunk).toString()).join(''), text);
        const ring = stream.ringOf(id);
        assert.ok(ring.bytes <= 140_000);
        assert.ok(ring.events[0].seq > 1);
        stream.close();
    });

    for (const state of ['running', 'succeeded']) {
        await check(`a cursor from a previous process replays the current ${state} state`, () => {
            const stream = makeStream();
            const id = contracts.ids.newId('job');
            stream.seed({ id, state, updated_at: Date.now() });
            const seen = [];
            const sub = stream.subscribe(id, { lastEventId: 999, onEvent: (e) => seen.push(e) });
            assert.deepEqual(seen.map((e) => e.type), state === 'running' ? ['state'] : ['state', 'end']);
            assert.ok(seen.every((e) => e.state === state));
            assert.equal(sub.ended, state !== 'running');
            sub.unsubscribe();
            stream.close();
        });
    }

    await check('an in-range cursor still resumes after the acknowledged event', () => {
        const stream = makeStream();
        const id = contracts.ids.newId('job');
        stream.state(id, 'running');
        stream.output(id, 'first');
        stream.output(id, 'second');
        const seen = [];
        const sub = stream.subscribe(id, { lastEventId: 2, onEvent: (e) => seen.push(e) });
        assert.deepEqual(seen.map((e) => e.chunk), ['second']);
        stream.output(id, 'third');
        assert.deepEqual(seen.map((e) => e.seq), [3, 4]);
        sub.unsubscribe();
        stream.close();
    });
    done();
})();
