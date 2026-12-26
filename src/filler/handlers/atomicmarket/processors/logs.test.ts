import 'mocha';
import { expect } from 'chai';
import DataProcessor, { ProcessingState } from '../../../processor';
import { createBlock, createMockModuleLoader, createTx, createActionTrace, processActionTrace } from '../../test-helper';
import { logProcessor } from './logs';

describe('atomicmarket logProcessor admin and royalty recipient actions', () => {
    it('logs updconftoken, refundbal, freezetoken, deldelphi, regroyrecv, and delroyrecv traces with their action payloads', async () => {
        const logged: Array<{ name: string; data: Record<string, any> }> = [];
        const processor = new DataProcessor(ProcessingState.HEAD, createMockModuleLoader());
        const core: any = { args: { atomicmarket_account: 'atomicmarket' } };
        const db: any = {
            logTrace: async (_block: any, _tx: any, trace: any, data: Record<string, any>) => {
                logged.push({ name: trace.act.name, data });
            },
        };

        const destroy = logProcessor(core, processor);
        try {
            const block = createBlock();
            const tx = createTx();

            await processActionTrace(
                processor,
                db,
                block,
                tx,
                createActionTrace('atomicmarket', 'updconftoken', {
                    token_contract: 'cyphrcoin',
                    token_symbol: '8,CYPHR',
                })
            );
            await processActionTrace(
                processor,
                db,
                block,
                tx,
                createActionTrace('atomicmarket', 'refundbal', {
                    owner: 'soonmarket',
                    token_symbol: '8,CYPHR',
                })
            );
            await processActionTrace(
                processor,
                db,
                block,
                tx,
                createActionTrace('atomicmarket', 'freezetoken', {
                    token_symbol: '8,CYPHR',
                    frozen: true,
                })
            );
            await processActionTrace(
                processor,
                db,
                block,
                tx,
                createActionTrace('atomicmarket', 'deldelphi', {
                    listing_symbol: '2,USD',
                    settlement_symbol: '8,WAX',
                })
            );
            await processActionTrace(
                processor,
                db,
                block,
                tx,
                createActionTrace('atomicmarket', 'regroyrecv', {
                    owner: 'recip1',
                })
            );
            await processActionTrace(
                processor,
                db,
                block,
                tx,
                createActionTrace('atomicmarket', 'delroyrecv', {
                    owner: 'recip1',
                })
            );

            expect(logged).to.deep.equal([
                {
                    name: 'updconftoken',
                    data: { token_contract: 'cyphrcoin', token_symbol: '8,CYPHR' },
                },
                {
                    name: 'refundbal',
                    data: { owner: 'soonmarket', token_symbol: '8,CYPHR' },
                },
                {
                    name: 'freezetoken',
                    data: { token_symbol: '8,CYPHR', frozen: true },
                },
                {
                    name: 'deldelphi',
                    data: { listing_symbol: '2,USD', settlement_symbol: '8,WAX' },
                },
                {
                    name: 'regroyrecv',
                    data: { owner: 'recip1' },
                },
                {
                    name: 'delroyrecv',
                    data: { owner: 'recip1' },
                },
            ]);
        } finally {
            destroy();
        }
    });
});
