import type { RedisClientInstance } from '../connections/redis';

import logger from './logger';

// Redis answers in a few milliseconds. A request that waits longer is better
// served without the cache and the rate limit.
export const REDIS_DEADLINE_MS = 500;

// After a missed deadline, requests skip Redis for this long. iovalkey keeps
// each unanswered command until the connection closes, so a hung server would
// otherwise fill the memory and count all those requests at once on its return.
export const REDIS_COOL_DOWN_MS = 5_000;

const LOG_INTERVAL_MS = 10_000;

// The states in which iovalkey has lost its connection. A client that connects
// for the first time is in none of them, so a start waits for it.
const DOWN_STATES = ['reconnecting', 'disconnecting', 'close', 'end'];

const skipUntil = new WeakMap<RedisClientInstance, number>();

/**
 * Runs one Redis command for an HTTP request and rejects when the connection is
 * down or the answer takes longer than the deadline.
 *
 * Without it, iovalkey queues a command until the connection is back, and the
 * request waits with it. The deadline stays out of RedisConnection because the
 * filler shares that class and must keep its retries.
 */
export async function withRedisDeadline<T>(
    redis: RedisClientInstance, command: () => Promise<T>, deadlineMs: number = REDIS_DEADLINE_MS
): Promise<T> {
    if (DOWN_STATES.includes(redis.status)) {
        throw new Error(`Redis connection is down: ${redis.status}`);
    }

    const until = skipUntil.get(redis);

    if (until !== undefined) {
        if (Date.now() < until) {
            throw new Error('Redis did not answer a recent command in time');
        }

        // This command is the probe. The others skip Redis until it has an answer.
        skipUntil.set(redis, Date.now() + REDIS_COOL_DOWN_MS);
    }

    return new Promise<T>((resolve, reject) => {
        let answered = false;

        const timer = setTimeout(() => {
            // A blocked event loop runs the timer before it reads the socket.
            // The answer can be there already, and setImmediate runs after it.
            setImmediate(() => {
                if (answered) {
                    return;
                }

                skipUntil.set(redis, Date.now() + REDIS_COOL_DOWN_MS);
                reject(new Error(`Redis did not answer in ${deadlineMs} ms`));
            });
        }, deadlineMs);

        const settle = (): void => {
            answered = true;
            clearTimeout(timer);
        };

        command().then(value => {
            settle();
            skipUntil.delete(redis);
            resolve(value);
        }, error => {
            settle();
            reject(error);
        });
    });
}

let lastLog = 0;

/** Every request fails the same way in an outage, so one line per interval is enough. */
export function logRedisFailure(message: string, error: unknown): void {
    const now = Date.now();

    if (now - lastLog < LOG_INTERVAL_MS) {
        return;
    }

    lastLog = now;
    // The error object holds the command with its arguments, such as a client
    // address or a cached response.
    logger.warn(message, { error: error instanceof Error ? error.message : String(error) });
}
