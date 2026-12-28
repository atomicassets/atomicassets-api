import * as sinon from 'sinon';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RedisClientInstance } from '../connections/redis';
import logger from './logger';
import { logRedisFailure, REDIS_COOL_DOWN_MS, withRedisDeadline } from './redis-deadline';

const client = (status: string): RedisClientInstance => ({ status }) as unknown as RedisClientInstance;

async function failure(promise: Promise<unknown>): Promise<string> {
    return promise.then(() => 'resolved', error => error.message);
}

describe('withRedisDeadline', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('returns the answer and passes a command error through', async () => {
        expect(await withRedisDeadline(client('ready'), async () => 'PONG')).to.equal('PONG');
        expect(await failure(withRedisDeadline(client('ready'), async () => {
            throw new Error('WRONGPASS');
        }))).to.equal('WRONGPASS');
    });

    it('rejects a command that takes longer than the deadline', async () => {
        expect(await failure(withRedisDeadline(client('ready'), () => new Promise(() => undefined), 10)))
            .to.equal('Redis did not answer in 10 ms');
    });

    it('sends no command on a lost connection', async () => {
        let sent = 0;
        const command = async (): Promise<number> => ++sent;

        for (const status of ['reconnecting', 'disconnecting', 'close', 'end']) {
            expect(await failure(withRedisDeadline(client(status), command))).to.equal(`Redis connection is down: ${status}`);
        }
        expect(sent).to.equal(0);
    });

    it('waits for the first connection of a new client', async () => {
        expect(await withRedisDeadline(client('connecting'), async () => 'OK')).to.equal('OK');
    });

    it('sends one probe after the cool-down and returns to Redis on its answer', async () => {
        const redis = client('ready');
        const never = (): Promise<never> => new Promise(() => undefined);
        let sent = 0;
        const command = async (): Promise<number> => ++sent;

        await failure(withRedisDeadline(redis, never, 10));

        vi.useFakeTimers({ toFake: ['Date'] });
        expect(await failure(withRedisDeadline(redis, command))).to.equal('Redis did not answer a recent command in time');

        vi.setSystemTime(Date.now() + REDIS_COOL_DOWN_MS + 1);
        const probe = withRedisDeadline(redis, command);
        expect(await failure(withRedisDeadline(redis, command))).to.equal('Redis did not answer a recent command in time');
        expect(await probe).to.equal(1);
        expect(await withRedisDeadline(redis, command)).to.equal(2);
    });

    it('takes an answer that waits in the socket while the event loop is blocked', async () => {
        const answer = withRedisDeadline(client('ready'), () => new Promise<string>(resolve => {
            setTimeout(() => setImmediate(() => resolve('PONG')), 5);
        }), 10);
        const end = Date.now() + 30;
        while (Date.now() < end) { /* block the event loop past the deadline */ }

        expect(await answer).to.equal('PONG');
    });
});

describe('logRedisFailure', () => {
    it('logs the message without the arguments of the failed command', () => {
        const warn = sinon.stub(logger, 'warn');

        try {
            logRedisFailure('Cache failed', Object.assign(new Error('READONLY'), { command: { name: 'set', args: ['key', 'body'] } }));

            expect(warn.firstCall.args).to.deep.equal(['Cache failed', { error: 'READONLY' }]);
        } finally {
            warn.restore();
        }
    });
});
