import type { ClientRateLimitInfo, Options, Store } from 'express-rate-limit';
import { MemoryStore } from 'express-rate-limit';

import { logRedisFailure } from './redis-deadline';

/**
 * Counts in Redis, and in the memory of this process while Redis does not
 * answer. A slow Redis then never turns the rate limit off, but each API
 * process counts alone.
 */
export class FallbackRateLimitStore implements Store {
    private readonly memory = new MemoryStore();

    constructor(private readonly redis: Store) {}

    init(options: Options): void {
        // The Redis store loads its scripts here and loads them again on the first
        // request that misses them. express-rate-limit does not wait for init.
        Promise.resolve(this.redis.init?.(options))
            .catch(error => logRedisFailure('Rate limit store is not available at startup', error));
        this.memory.init(options);
    }

    async increment(key: string): Promise<ClientRateLimitInfo> {
        return this.withFallback(store => store.increment(key));
    }

    async decrement(key: string): Promise<void> {
        await this.withFallback(async store => store.decrement(key));
    }

    async resetKey(key: string): Promise<void> {
        await this.withFallback(async store => store.resetKey(key));
    }

    shutdown(): void {
        this.memory.shutdown();
    }

    private async withFallback<T>(command: (store: Store) => T | Promise<T>): Promise<T> {
        try {
            return await command(this.redis);
        } catch (error) {
            logRedisFailure('Rate limit store is not available, counting in memory', error);

            return command(this.memory);
        }
    }
}
