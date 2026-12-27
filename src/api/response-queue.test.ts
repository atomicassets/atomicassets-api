import { describe, expect, it } from 'vitest';
import {EventEmitter} from 'events';
import express from 'express';
import sinon from 'sinon';
import {ResponseQueue} from './response-queue';

function response() {
    return new EventEmitter() as express.Response;
}

describe('Large response queue', () => {
    it('skips an overdue waiter when the timer has not run yet', async () => {
        const now = sinon.stub(performance, 'now').returns(0);
        try {
            const queue = new ResponseQueue();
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
        expect(await new ResponseQueue().acquire(res)).to.equal(undefined);
        expect(res.eventNames()).to.deep.equal([]);
    });

    it('holds capacity through both handler settlement and close in either order', async () => {
        const queue = new ResponseQueue();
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
            const queue = new ResponseQueue();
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
