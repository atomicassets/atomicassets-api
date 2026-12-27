import { describe, expect, it } from 'vitest';
import { describe, expect, it } from 'vitest';
import {EventEmitter} from 'events';
import express from 'express';
import sinon from 'sinon';
import {createLargePageQueue, ResponseQueue} from './response-queue';

const limits = {active: 2, queued: 8, wait_ms: 5000};

function response() {
    return new EventEmitter() as express.Response;
}

describe('Large page queue config', () => {
    it('creates no queue without the config block', () => {
        expect(createLargePageQueue(undefined)).to.equal(undefined);
    });

    it('applies the configured limits', async () => {
        const queue = createLargePageQueue({active: 1, queued: 0, wait_ms: 1})!;
        expect(await queue.acquire(response())).to.be.a('function');
        expect(await queue.acquire(response()).catch(error => error.code)).to.equal(503);
    });

    it('applies its own active, queued and wait_ms values', async () => {
        const clock = sinon.useFakeTimers({ toNotFake: ['nextTick', 'queueMicrotask'] });
        try {
            const queue = createLargePageQueue({active: 1, queued: 1, wait_ms: 300})!;
            const slow = response();
            const settleSlow = await queue.acquire(slow);
            const outcomes: string[] = [];
            const track = (name: string) => queue.acquire(response())
                .then(() => outcomes.push(name + ' admitted'), error => outcomes.push(name + ' ' + error.code));

            track('second');
            track('third');
            await clock.tickAsync(0);
            expect(outcomes).to.deep.equal(['third 503']);
            await clock.tickAsync(299);
            expect(outcomes).to.deep.equal(['third 503']);
            await clock.tickAsync(1);
            expect(outcomes).to.deep.equal(['third 503', 'second 503']);

            // A response the client still reads gives its slot back after the same time.
            settleSlow!();
            await clock.tickAsync(1);
            track('fourth');
            await clock.tickAsync(298);
            expect(outcomes).to.have.length(2);
            await clock.tickAsync(1);
            expect(outcomes[2]).to.equal('fourth admitted');
        } finally {
            clock.restore();
        }
    });

    for (const {config, message} of [
        {config: null, message: /large_asset_pages null/},
        {config: true, message: /large_asset_pages true/},
        {config: {}, message: /large_asset_pages\.active undefined/},
        {config: {...limits, active: 0}, message: /large_asset_pages\.active 0/},
        {config: {...limits, active: '2'}, message: /large_asset_pages\.active "2"/},
        {config: {...limits, queued: -1}, message: /large_asset_pages\.queued -1/},
        {config: {...limits, queued: 1.5}, message: /large_asset_pages\.queued 1\.5/},
        {config: {active: 2, queued: 8}, message: /large_asset_pages\.wait_ms undefined/},
        {config: {...limits, wait_ms: 0}, message: /large_asset_pages\.wait_ms 0/},
        {config: {...limits, wait_ms: 2 ** 31}, message: /large_asset_pages\.wait_ms 2147483648/},
    ]) {
        it(`rejects ${JSON.stringify(config)}`, () => {
            expect(() => createLargePageQueue(config as never)).to.throw(message);
        });
    }
});

describe('Large response queue', () => {
    it('frees the slot of a slow reader after the wait limit and only once', async () => {
        const clock = sinon.useFakeTimers({ toNotFake: ['nextTick', 'queueMicrotask'] });
        try {
            const queue = new ResponseQueue({active: 1, queued: 2, wait_ms: 5000});
            const [slow, b, c] = Array.from({length: 3}, response);
            const settleSlow = await queue.acquire(slow);
            // A handler that still runs keeps its slot for any time.
            await clock.tickAsync(20000);
            settleSlow!();
            await clock.tickAsync(1000);
            const admitted: string[] = [];
            const second = queue.acquire(b).then(done => { admitted.push('b'); return done; });
            const third = queue.acquire(c).then(done => { admitted.push('c'); return done; }, error => error.code);
            await clock.tickAsync(3999);
            expect(admitted).to.deep.equal([]);
            await clock.tickAsync(1);
            expect(admitted).to.deep.equal(['b']);
            // The late end of the slow response must not free the slot of the next one.
            slow.emit('finish');
            slow.emit('close');
            settleSlow!();
            await clock.tickAsync(0);
            expect(admitted).to.deep.equal(['b']);
            (await second)!();
            b.emit('finish');
            (await third)();
            c.emit('finish');
            expect(admitted).to.deep.equal(['b', 'c']);
            expect(clock.countTimers()).to.equal(0);
            for (const res of [slow, b, c]) expect(res.eventNames()).to.deep.equal([]);
        } finally {
            clock.restore();
        }
    });

    it('skips an overdue waiter when the timer has not run yet', async () => {
        const now = sinon.stub(performance, 'now').returns(0);
        try {
            const queue = new ResponseQueue(limits);
            const [a, b, late, next] = Array.from({length: 4}, response);
            const first = await queue.acquire(a);
            const second = await queue.acquire(b);
            const expired = queue.acquire(late).catch(error => error.code);
            now.returns(1000);
            const waiting = queue.acquire(next);
            now.returns(5050);
            first!();
            a.emit('finish');
            expect(await expired).to.equal(503);
            expect(late.eventNames()).to.deep.equal([]);
            (await waiting)!();
            next.emit('finish');
            second!();
            b.emit('finish');
        } finally {
            now.restore();
        }
    });

    it('skips sockets that closed before admission', async () => {
        const res = response();
        res.destroyed = true;
        expect(await new ResponseQueue(limits).acquire(res)).to.equal(undefined);
        expect(res.eventNames()).to.deep.equal([]);
    });

    it('holds capacity through both handler settlement and close in either order', async () => {
        const queue = new ResponseQueue(limits);
        const [a, b, c, d] = Array.from({length: 4}, response);
        const first = await queue.acquire(a);
        const second = await queue.acquire(b);
        const admitted: string[] = [];
        const third = queue.acquire(c).then(done => { admitted.push('c'); return done; });
        const fourth = queue.acquire(d).then(done => { admitted.push('d'); return done; });
        a.emit('close');
        second!();
        await Promise.resolve();
        expect(admitted).to.deep.equal([]);
        first!();
        first!();
        a.emit('finish');
        (await third)!();
        expect(admitted).to.deep.equal(['c']);
        b.emit('finish');
        (await fourth)!();
        expect(admitted).to.deep.equal(['c', 'd']);
        c.emit('close');
        d.emit('finish');
        for (const res of [a, b, c, d]) expect(res.eventNames()).to.deep.equal([]);
    });

    it('removes disconnected waiters and times out after five seconds', async () => {
        const clock = sinon.useFakeTimers({ toNotFake: ['nextTick', 'queueMicrotask'] });
        try {
            const queue = new ResponseQueue(limits);
            const a = response();
            const b = response();
            const first = await queue.acquire(a);
            const second = await queue.acquire(b);
            const waiting = Array.from({length: 8}, response);
            const pending = waiting.map(res => queue.acquire(res).catch(error => error.code));
            expect(await queue.acquire(response()).catch(error => error.code)).to.equal(503);
            waiting[0].emit('close');
            expect(await pending[0]).to.equal(undefined);
            const last = response();
            const replacement = queue.acquire(last).catch(error => error.code);
            await clock.tickAsync(4999);
            expect(clock.countTimers()).to.equal(8);
            first!();
            a.emit('finish');
            (await pending[1])();
            waiting[1].emit('finish');
            (await pending[2])();
            await clock.tickAsync(1);
            expect(await Promise.all(pending.slice(3))).to.deep.equal(Array(5).fill(503));
            expect(await replacement).to.equal(503);
            waiting[2].emit('finish');
            second!();
            b.emit('finish');
            expect(clock.countTimers()).to.equal(0);
            for (const res of [...waiting, last]) expect(res.eventNames()).to.deep.equal([]);
        } finally {
            clock.restore();
        }
    });
});
