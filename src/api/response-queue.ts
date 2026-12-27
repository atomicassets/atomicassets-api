import type {Response} from 'express';
import type {ILargeAssetPagesConfig} from '../types/config';
import {ApiError} from './error';

export class QueueFullError extends ApiError {
    constructor() {
        super('Too many large asset requests. Retry in one second.', 503);
    }
}

type Settle = () => void;

// Node runs a timer with a longer delay at once.
const MAX_TIMER_MS = 2 ** 31 - 1;

function assertInteger(key: keyof ILargeAssetPagesConfig, value: unknown, min: number, max: number): void {
    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
        throw new Error(`Invalid large_asset_pages.${key} ${JSON.stringify(value)}: expected an integer from ${min} to ${max}`);
    }
}

// Returns undefined without the config block, so nothing queues. A value that does
// not fit throws here and stops the server at startup.
export function createLargePageQueue(config?: ILargeAssetPagesConfig): ResponseQueue | undefined {
    if (config === undefined) return;
    if (config === null || typeof config !== 'object') {
        throw new Error(`Invalid large_asset_pages ${JSON.stringify(config)}: expected an object with active, queued and wait_ms`);
    }
    assertInteger('active', config.active, 1, Number.MAX_SAFE_INTEGER);
    assertInteger('queued', config.queued, 0, Number.MAX_SAFE_INTEGER);
    assertInteger('wait_ms', config.wait_ms, 1, MAX_TIMER_MS);
    return new ResponseQueue(config);
}

export class ResponseQueue {
    private active = 0;
    private readonly waiting = new Set<() => boolean>();

    constructor(private readonly limits: ILargeAssetPagesConfig) { }

    async acquire(res: Response): Promise<Settle | undefined> {
        if (res.destroyed) return;
        if (this.active < this.limits.active) return this.start(res);
        if (this.waiting.size >= this.limits.queued) throw new QueueFullError();

        return new Promise((resolve, reject) => {
            const waitMs = this.limits.wait_ms;
            const deadline = performance.now() + waitMs;
            const remove = () => {
                clearTimeout(timer);
                res.off('close', cancel);
                this.waiting.delete(admit);
            };
            const cancel = () => {
                remove();
                resolve(undefined);
            };
            const admit = () => {
                remove();
                // A finish event can run before an overdue timer after serialization.
                if (performance.now() >= deadline) {
                    reject(new QueueFullError());
                    return false;
                }
                resolve(this.start(res));
                return true;
            };
            const timer = setTimeout(() => {
                remove();
                reject(new QueueFullError());
            }, waitMs);
            this.waiting.add(admit);
            res.once('close', cancel);
        });
    }

    private start(res: Response): Settle {
        this.active++;
        let settled = false;
        let ended = false;
        let released = false;
        let hold: NodeJS.Timeout | undefined;
        // A closed socket can leave SQL running. A finished handler can leave gzip running.
        const release = () => {
            if (!settled || !ended || released) return;
            released = true;
            this.active--;
            for (const admit of this.waiting) {
                if (admit()) break;
            }
        };
        const end = () => {
            res.off('finish', end);
            res.off('close', end);
            clearTimeout(hold);
            ended = true;
            release();
        };
        res.once('finish', end);
        res.once('close', end);
        return () => {
            if (settled) return;
            settled = true;
            // A client that reads slowly keeps its response but not its slot.
            if (!ended) hold = setTimeout(end, this.limits.wait_ms);
            release();
        };
    }
}
