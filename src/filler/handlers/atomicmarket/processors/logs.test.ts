import 'mocha';
import { expect } from 'chai';
import DataProcessor, { ProcessingState } from '../../../processor';
import { createBlock, createMockModuleLoader, createTx, createActionTrace, processActionTrace } from '../../test-helper';
import { logProcessor } from './logs';

describe('atomicmarket logProcessor admin token actions', () => {
    it('logs updconftoken, refundbal, and freezetoken action traces with their action payloads', async () => {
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
            ]);
        } finally {
            destroy();
        }
    });
});
