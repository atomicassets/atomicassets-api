import 'mocha';
import { expect } from 'chai';

import { getHandlers } from '.';
import { handlers as handlerClasses } from './loader';
import { createMockModuleLoader, createMockNotifier } from './test-helper';
import DataProcessor, { ProcessingState } from '../processor';

const ACCOUNTS = {
    atomicassets_account: 'atomicassets', atomicmarket_account: 'atomicmarket', atomicdropsx_account: 'atomicdropsx',
    atomicpacksx_account: 'atomicpacksx', atomictools_account: 'atomictools', delphioracle_account: 'delphioracle',
    simpleassets_account: 'simpleassets', bridge_account: 'bridge',
};

// Every action that a contract sends to itself to report what it did.
const CONTRACT_LOGS: Record<string, Record<string, string[]>> = {
    atomicassets: {
        atomicassets: [
            'logtransfer', 'lognewoffer', 'lognewtempl', 'logmint', 'logsetdata', 'logsetdatatl', 'logrampayer',
            'logbackasset', 'logburnasset',
        ],
    },
    atomicmarket: {
        atomicmarket: [
            'lognewsale', 'lognewauct', 'lognewbuyo', 'lognewtbuyo', 'logsalestart', 'logauctstart', 'logroyfound',
            'logroytempl', 'logroyattr', 'logroydust',
        ],
    },
    atomicdropsx: { atomicdropsx: ['lognewdrop'] },
    atomicpacksx: { atomicpacksx: ['lognewpack', 'lognewroll', 'logresult'] },
    atomictools: { atomictools: ['lognewlink', 'loglinkstart'] },
    delphioracle: {},
    simpleassets: { simpleassets: ['createlog', 'burnlog'], atomicassets: ['logmint'] },
};

// Not sent by any known contract version. Kept for older variants.
const UNREGISTERED = ['atomicdropsx:logclaim'];

async function register(handler: string): Promise<{ processor: any, stop: () => any }> {
    const filler: any = {
        jobs: { add: (): void => undefined }, reader: { name: 'reader' }, shouldDeferDrain: (): boolean => false,
        connection: { database: { createPool: (): any => ({ on: (): void => undefined, end: async (): Promise<void> => undefined }) } },
    };
    const processor: any = new DataProcessor(ProcessingState.HEAD, createMockModuleLoader());
    const [instance] = getHandlers([{ handler, args: { ...ACCOUNTS, store_logs: true, store_transfers: true } }], filler);

    return { processor, stop: await instance.register(processor, createMockNotifier()) };
}

describe('contract logs', () => {
    it('lists every handler', () => {
        expect(Object.keys(CONTRACT_LOGS).sort()).to.deep.equal(handlerClasses.map(handler => handler.handlerName).sort());
    });

    for (const [handler, contracts] of Object.entries(CONTRACT_LOGS)) {
        for (const [contract, actions] of Object.entries(contracts)) {
            for (const action of actions) {
                it(`${handler} takes ${contract}:${action} only from the contract`, async () => {
                    const { processor, stop } = await register(handler);

                    try {
                        expect(processor.isContractLog(contract, action)).to.equal(true);
                        expect(processor.actionTraceNeeded(contract, action).process).to.equal(true);
                    } finally {
                        stop();
                    }
                });
            }
        }

        it(`${handler} registers no other contract log and listens to no unlisted one`, async () => {
            const { processor, stop } = await register(handler);

            try {
                const expected = Object.entries(contracts).flatMap(([contract, actions]) => actions.map(action => contract + ':' + action));
                const registered = processor.contractLogs.flatMap((row: any) => row.actions.map((action: string) => row.contract + ':' + action));
                const listened: string[] = processor.traceListeners
                    .map((row: any) => row.contract + ':' + row.action)
                    .filter((name: string) => /:log|log$/.test(name));

                expect(registered.sort()).to.deep.equal(expected.sort());
                expect(listened.filter(name => !expected.includes(name) && !UNREGISTERED.includes(name))).to.deep.equal([]);
            } finally {
                stop();
            }
        });
    }
});
