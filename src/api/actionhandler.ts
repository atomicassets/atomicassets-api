import { DB } from './server';
import { RequestValues } from './namespaces/utils';

export interface ActionHandlerContext<T> {
    pathParams: RequestValues,
    db: DB,
    coreArgs: T,
    isDisconnected?: () => boolean,
    cacheMissKey?: string,
    sharedReply?: {body?: Buffer}
}

export type ActionHandler = (params: RequestValues, ctx: ActionHandlerContext<any>) => Promise<any>;
