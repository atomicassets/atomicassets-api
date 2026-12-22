import { DB } from './server';
import { RequestValues } from './namespaces/utils';
import type { ResponseQueue } from './response-queue';

export interface ActionHandlerContext<T> {
    pathParams: RequestValues,
    db: DB,
    coreArgs: T,
    isDisconnected?: () => boolean,
    acquireResponse?: (queue: ResponseQueue) => Promise<void>,
    cacheMissKey?: string,
    sharedReply?: {body?: Buffer}
}

export type ActionHandler = (params: RequestValues, ctx: ActionHandlerContext<any>) => Promise<any>;
