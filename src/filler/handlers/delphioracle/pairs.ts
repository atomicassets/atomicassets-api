import { retryTransient, RetryOptions } from '../../../utils/retry';

export type PairsTableRow = {
    active: boolean,
    bounty_awarded: boolean,
    bounty_edited_by_custodians: boolean,
    proposer: string,
    name: string,
    bounty_amount: string,
    approving_custodians: string[],
    approving_oracles: string[],
    base_symbol: string,
    base_type: number,
    base_contract: string,
    quote_symbol: string,
    quote_type: number,
    quote_contract: string,
    quoted_precision: string
};

type ChainRpc = {
    get_info(): Promise<any>,
    get_table_rows(params: any): Promise<any>
};

class NodeBehindError extends Error {}

export function oraclePairToDatabaseRow(contract: string, table: PairsTableRow): any {
    return {
        contract,
        delphi_pair_name: table.name,
        base_symbol: table.base_symbol.split(',')[1],
        base_precision: table.base_symbol.split(',')[0],
        quote_symbol: table.quote_symbol.split(',')[1],
        quote_precision: table.quote_symbol.split(',')[0],
        median: 1, // should not be 0
        median_precision: table.quoted_precision,
        updated_at_time: 0,
        updated_at_block: 0
    };
}

/**
 * Reads one oracle pair from the chain and returns its delphioracle_pairs row,
 * or null when the chain does not have the pair.
 *
 * The caller drops data on null, so only a complete answer from a node that has
 * reached `blockNum` gives it. A failed read, an answer that is not usable and a
 * node that stays behind the block all throw.
 */
export async function fetchOraclePair(
    rpc: ChainRpc, contract: string, pair: string, blockNum: number, retryOptions: RetryOptions = {}
): Promise<any | null> {
    await retryTransient(async () => {
        const headBlock = Number(String((await rpc.get_info()).head_block_num));

        if (!(headBlock >= blockNum)) {
            throw new NodeBehindError('DelphiOracle: The chain node is at block #' + headBlock + ', behind block #' + blockNum);
        }
    }, {label: 'delphi pair read', shouldRetry: error => error instanceof NodeBehindError, ...retryOptions});

    const resp = await rpc.get_table_rows({
        json: true, code: contract, scope: contract,
        table: 'pairs', lower_bound: pair, upper_bound: pair
    });

    if (Array.isArray(resp.rows) && resp.rows.length === 0 && !resp.more) {
        return null;
    }

    if (resp.rows?.[0]?.name !== pair) {
        throw new Error('DelphiOracle: Unexpected answer to the read of delphi pair ' + pair + ' of ' + contract);
    }

    return oraclePairToDatabaseRow(contract, resp.rows[0]);
}
