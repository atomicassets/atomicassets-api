import { describe, expect, it } from 'vitest';

import * as sinon from 'sinon';

import { fetchOraclePair } from './pairs';
import logger from '../../../utils/logger';
import { encodeDatabaseName } from '../../utils';

const ROW = {
    name: 'waxpusd', base_symbol: '8,WAX', quote_symbol: '2,USD', quoted_precision: 4,
};

function createRpc(heads: any[], answer: any): { rpc: any, calls: any[] } {
    const calls: any[] = [];

    return {
        calls,
        rpc: {
            get_info: async (): Promise<any> => ({head_block_num: heads.length > 1 ? heads.shift() : heads[0]}),
            get_table_rows: async (params: any): Promise<any> => {
                calls.push(params);

                if (answer instanceof Error) {
                    throw answer;
                }

                return answer;
            }
        }
    };
}

async function catchError(promise: Promise<any>): Promise<any> {
    try {
        await promise;
    } catch (e) {
        return e;
    }

    throw new Error('Expected a rejection');
}

const noSleep = {sleep: async (): Promise<void> => undefined};

describe('fetchOraclePair', () => {
    it('returns the database row of a pair the chain has', async () => {
        const {rpc, calls} = createRpc([500], {rows: [ROW], more: false});

        expect(await fetchOraclePair(rpc, 'delphioracle', 'waxpusd', 500, noSleep)).to.deep.equal({
            contract: 'delphioracle', delphi_pair_name: 'waxpusd',
            base_symbol: 'WAX', base_precision: '8', quote_symbol: 'USD', quote_precision: '2',
            median: 1, median_precision: '4', updated_at_time: 0, updated_at_block: 0
        });
        expect(calls).to.deep.equal([{
            json: true, code: 'delphioracle', scope: 'delphioracle',
            table: 'pairs', lower_bound: 'waxpusd', upper_bound: 'waxpusd'
        }]);
    });

    it('reads a pair with a 13 character name by its chain name and returns its stored name', async () => {
        const name = 'waxpusd.eosij';
        const {rpc, calls} = createRpc([500], {rows: [{...ROW, name}], more: false});

        const row = await fetchOraclePair(rpc, 'delphioracle', name, 500, noSleep);

        expect(calls[0].lower_bound).to.equal(name);
        expect(row!.delphi_pair_name).to.equal(encodeDatabaseName(name)).and.to.have.length(12);
    });

    for (const [name, overrides] of [
        ['a base symbol that is no symbol', {base_symbol: '8,wax'}],
        ['a quote symbol that is no symbol', {quote_symbol: '2,'}],
        ['a precision above the stored maximum', {quoted_precision: '2147483648'}],
    ] as Array<[string, any]>) {
        it(`returns null and warns for a pair with ${name}`, async () => {
            const warn = sinon.stub(logger, 'warn');
            const {rpc} = createRpc([500], {rows: [{...ROW, ...overrides}], more: false});

            try {
                expect(await fetchOraclePair(rpc, 'delphioracle', 'waxpusd', 500, noSleep)).to.equal(null);
                expect(warn.callCount).to.equal(1);
            } finally {
                warn.restore();
            }
        });
    }

    it('returns null for a pair the chain does not have', async () => {
        const {rpc} = createRpc([500], {rows: [], more: false});

        expect(await fetchOraclePair(rpc, 'delphioracle', 'waxpusd', 500, noSleep)).to.equal(null);
    });

    it('passes a failed read on', async () => {
        const {rpc} = createRpc([500], new Error('HTTP 503'));

        expect((await catchError(fetchOraclePair(rpc, 'delphioracle', 'waxpusd', 500, noSleep))).message).to.equal('HTTP 503');
    });

    for (const [name, answer] of [
        ['has no rows field', {}],
        ['stopped before the end of the range', {rows: [], more: true}],
        ['holds a row the node could not decode', {rows: ['00ff'], more: false}],
        ['holds another pair', {rows: [{...ROW, name: 'waxpeur'}], more: false}],
    ] as Array<[string, any]>) {
        it(`throws on an answer that ${name}`, async () => {
            const {rpc} = createRpc([500], answer);

            expect((await catchError(fetchOraclePair(rpc, 'delphioracle', 'waxpusd', 500, noSleep))).message)
                .to.include('Unexpected answer');
        });
    }

    it('waits for a node that is behind the block', async () => {
        const {rpc, calls} = createRpc([498, 499, 500], {rows: [ROW], more: false});

        expect((await fetchOraclePair(rpc, 'delphioracle', 'waxpusd', 500, noSleep)).delphi_pair_name).to.equal('waxpusd');
        expect(calls.length).to.equal(1);
    });

    it('throws when the node stays behind the block', async () => {
        const {rpc, calls} = createRpc([499], {rows: [], more: false});

        expect((await catchError(fetchOraclePair(rpc, 'delphioracle', 'waxpusd', 500, noSleep))).message)
            .to.include('behind block #500');
        expect(calls.length).to.equal(0);
    });
});
