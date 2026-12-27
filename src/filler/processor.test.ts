import 'mocha';
import { expect } from 'chai';

import DataProcessor, { ProcessingState } from './processor';

describe('DataProcessor', () => {
    describe('registerContractLogs', () => {
        it('marks the actions of the registered contract until it is removed', () => {
            const processor = new DataProcessor(ProcessingState.HEAD);
            const remove = processor.registerContractLogs('contract1', ['lognew']);
            processor.registerContractLogs('contract2', ['logother']);

            expect(processor.isContractLog('contract1', 'lognew')).to.equal(true);
            expect(processor.isContractLog('contract2', 'lognew')).to.equal(false);
            expect(processor.isContractLog('contract1', 'transfer')).to.equal(false);

            remove();
            remove();

            expect(processor.isContractLog('contract1', 'lognew')).to.equal(false);
            expect(processor.isContractLog('contract2', 'logother')).to.equal(true);
        });
    });

    describe('contractRowNeeded', () => {
        it('skips undecodable rows only when every listener accepts it', () => {
            const processor = new DataProcessor(ProcessingState.HEAD);
            const listener = async (): Promise<void> => undefined;

            expect(processor.contractRowNeeded('oracle', 'pairs').skipUndecodable).to.equal(false);

            processor.onContractRow('oracle', 'pairs', listener, 0, { skipUndecodable: true });
            expect(processor.contractRowNeeded('oracle', 'pairs').skipUndecodable).to.equal(true);

            processor.onContractRow('oracle', 'pairs', listener, 0);
            expect(processor.contractRowNeeded('oracle', 'pairs').skipUndecodable).to.equal(false);
        });
    });
});
