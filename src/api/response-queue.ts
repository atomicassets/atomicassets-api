import type {Response} from 'express';
import {ApiError} from './error';

export class QueueFullError extends ApiError {
    constructor() {
        super('Too many large asset requests. Retry in one second.', 503);
    }
}

type Settle = () => void;

export class ResponseQueue {
    private active = 0;
    private readonly waiting = new Set<() => boolean>();

    async acquire(res: Response): Promise<Settle | undefined> {
        if (res.destroyed) return;
        if (this.active < 2) return this.start(res);
        if (this.waiting.size >= 8) throw new QueueFullError();

        return new Promise((resolve, reject) => {
            const waitMs = 5000;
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
            ended = true;
            release();
        };
        res.once('finish', end);
        res.once('close', end);
        return () => {
            settled = true;
            release();
        };
    }
}
