import { PoolClient } from 'pg';

import logger from '../../../utils/logger';
import { retryTransient, RetryOptions } from '../../../utils/retry';
import { encodeDatabaseName } from '../../utils';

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

export type PairRow = {
    contract: string,
    delphi_pair_name: string,
    base_symbol: string,
    base_precision: string,
    quote_symbol: string,
    quote_precision: string,
    median: number,
    median_precision: string,
    updated_at_time: number,
    updated_at_block: number
};

const SYMBOL = /^(\d+),([A-Z]{1,7})$/;
const MAX_PRECISION = BigInt(2 ** 31 - 1);

type ChainRpc = {
    get_info(): Promise<any>,
    get_table_rows(params: any): Promise<any>
};

class NodeBehindError extends Error {}

/**
 * Maps a pair of the oracle to its delphioracle_pairs row, or to null when it
 * has no row form. A price is wrong with any precision but the real
 * one, so such a pair is left out as a whole.
 */
export function oraclePairToDatabaseRow(contract: string, table: PairsTableRow): PairRow | null {
    const base = SYMBOL.exec(table.base_symbol);
    const quote = SYMBOL.exec(table.quote_symbol);

    if (!base || !quote || BigInt(table.quoted_precision) > MAX_PRECISION) {
        logger.warn('DelphiOracle: ignoring a pair without a row form', {
            pair: table.name, base_symbol: table.base_symbol, quote_symbol: table.quote_symbol,
            quoted_precision: table.quoted_precision
        });

        return null;
    }

    return {
        contract,
        delphi_pair_name: encodeDatabaseName(table.name),
        base_symbol: base[2],
        base_precision: base[1],
        quote_symbol: quote[2],
        quote_precision: quote[1],
        median: 1, // should not be 0
        median_precision: String(table.quoted_precision),
        updated_at_time: 0,
        updated_at_block: 0
    };
}

/** Adds a pair and returns whether it was missing. A stored one keeps its median. */
export async function insertOraclePairRow(client: PoolClient, row: PairRow): Promise<boolean> {
    const keys = Object.keys(row) as Array<keyof PairRow>;
    const result = await client.query(
        'INSERT INTO delphioracle_pairs (' + keys.map(key => client.escapeIdentifier(key)).join(',') +
        ') VALUES (' + keys.map((_, index) => '$' + (index + 1)).join(',') +
        ') ON CONFLICT (contract, delphi_pair_name) DO NOTHING',
        keys.map(key => row[key])
    );

    return result.rowCount > 0;
}

/**
 * Reads one oracle pair by its chain name and returns its delphioracle_pairs
 * row, or null when the chain has no such pair or none that can be stored.
 *
 * The caller drops data on null, so only a complete answer from a node that has
 * reached `blockNum` gives it. A failed read, an answer that is not usable and a
 * node that stays behind the block all throw.
 */
export async function fetchOraclePair(
    rpc: ChainRpc, contract: string, pair: string, blockNum: number, retryOptions: RetryOptions = {}
): Promise<PairRow | null> {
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
