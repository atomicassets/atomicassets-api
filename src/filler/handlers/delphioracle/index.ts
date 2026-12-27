import * as fs from 'fs';
import { PoolClient } from 'pg';

import { ContractHandler } from '../interfaces';
import { ShipBlock } from '../../../types/ship';
import { EosioContractRow } from '../../../types/eosio';
import { ContractDBTransaction } from '../../database';
import logger from '../../../utils/winston';
import { eosioTimestampToDate } from '../../../utils/eosio';
import { preventInt64Overflow } from '../../../utils/binary';
import { decodeDatabaseName, encodeDatabaseName } from '../../utils';
import Filler from '../../filler';
import DataProcessor from '../../processor';

export const DELPHIORACLE_BASE_PRIORITY = 0;

export type DelphiOracleArgs = {
    delphioracle_account: string
};

type PairsTableRow = {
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

type DatapointsTableRow = {
    id: string,
    owner: string,
    value: string,
    median: string,
    timestamp: string
};

type PairRow = {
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

export default class DelphiOracleHandler extends ContractHandler {
    static handlerName = 'delphioracle';

    declare readonly args: DelphiOracleArgs;

    config: {
        version: string
    };

    // Pairs stored by this process, pairs no usable row is known for, and the
    // block of the last stored median. A fork can undo any of them.
    private readonly pairs = new Set<string>();
    private readonly unusablePairs = new Set<string>();
    private readonly lastUpdated = new Map<string, number>();

    static async setup(client: PoolClient): Promise<boolean> {
        const existsQuery = await client.query(
            'SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2)',
            ['public', 'delphioracle_pairs']
        );

        if (!existsQuery.rows[0].exists) {
            logger.info('Could not find DelphiOracle tables. Create them now...');

            await client.query(fs.readFileSync('./definitions/tables/delphioracle_tables.sql', {
                encoding: 'utf8'
            }));

            logger.info('DelphiOracle tables successfully created');

            return true;
        }

        return false;
    }

    constructor(filler: Filler, args: {[key: string]: any}) {
        super(filler, args);

        if (typeof args.delphioracle_account !== 'string') {
            throw new Error('DelphiOracle: Argument missing in handler: delphioracle_account');
        }
    }

    async init(client: PoolClient): Promise<void> {
        try {
            const resp = await this.connection.chain.rpc.get_table_rows({
                json: true, code: this.args.delphioracle_account, scope: this.args.delphioracle_account,
                table: 'pairs', limit: 100
            });

            const createdPairs = [];

            for (const row of resp.rows) {
                const data = this.getDatabaseRow(row);

                if (data && await this.insertInitialPair(client, data)) {
                    createdPairs.push(data.delphi_pair_name);
                }
            }

            if (createdPairs.length > 0) {
                logger.info('Successfully created ' + createdPairs.length + ' delphi pairs', createdPairs);
            }
        } catch (e) {
            logger.warn('Failed to fetch current delphioracle pairs', e);
        }
    }

    // All handlers share the startup transaction, so each pair gets its own
    // savepoint.
    private async insertInitialPair(client: PoolClient, data: PairRow): Promise<boolean> {
        await client.query('SAVEPOINT delphioracle_pair');

        try {
            const keys = Object.keys(data) as Array<keyof PairRow>;
            const result = await client.query(
                'INSERT INTO delphioracle_pairs (' +
                keys.map((key) => client.escapeIdentifier(key)).join(',') +
                ') VALUES (' +
                keys.map((_, index) => '$' + (index + 1)).join(',') +
                ') ON CONFLICT (contract, delphi_pair_name) DO NOTHING',
                keys.map(key => data[key])
            );

            await client.query('RELEASE SAVEPOINT delphioracle_pair');

            return result.rowCount > 0;
        } catch (e) {
            await client.query('ROLLBACK TO SAVEPOINT delphioracle_pair');
            logger.warn('DelphiOracle: could not store pair ' + data.delphi_pair_name, e);

            return false;
        }
    }

    async deleteDB(client: PoolClient): Promise<void> {
        const tables = ['delphioracle_pairs'];

        for (const table of tables) {
            await client.query(
                'DELETE FROM ' + client.escapeIdentifier(table) + ' WHERE contract = $1',
                [this.args.delphioracle_account]
            );
        }
    }

    async register(processor: DataProcessor): Promise<() => any> {
        const destructors: Array<() => any> = [];

        destructors.push(
            processor.onContractRow(this.args.delphioracle_account, 'datapoints', async (db: ContractDBTransaction, block: ShipBlock, delta: EosioContractRow<DatapointsTableRow>) => {
                if (!this.pairs.has(delta.scope) && !this.lastUpdated.has(delta.scope)) {
                    const existsQuery = await this.connection.database.query(
                        'SELECT delphi_pair_name FROM delphioracle_pairs WHERE contract = $1 AND delphi_pair_name = $2',
                        [this.args.delphioracle_account, delta.scope]
                    );

                    if (existsQuery.rowCount === 0 && !await this.fillPair(db, delta.scope)) {
                        return;
                    }
                }

                const median = preventInt64Overflow(delta.value.median);

                // A zero is no price and never replaces a stored median.
                if (median === '0') {
                    return;
                }

                if ((this.lastUpdated.get(delta.scope) ?? 0) + 30 < block.block_num) {
                    await db.update('delphioracle_pairs', {
                        median,
                        updated_at_time: eosioTimestampToDate(block.timestamp).getTime(),
                        updated_at_block: block.block_num
                    }, {
                        str: 'contract = $1 AND delphi_pair_name = $2',
                        values: [this.args.delphioracle_account, delta.scope]
                    }, ['contract', 'delphi_pair_name']);

                    this.lastUpdated.set(delta.scope, block.block_num);
                }

            }, DELPHIORACLE_BASE_PRIORITY + 20, {headOnly: true})
        );

        destructors.push(
            processor.onContractRow(this.args.delphioracle_account, 'pairs', async (db: ContractDBTransaction, block: ShipBlock, delta: EosioContractRow<PairsTableRow>) => {
                await this.savePair(db, delta.value);
            }, DELPHIORACLE_BASE_PRIORITY + 10, {headOnly: true, skipUndecodable: true})
        );

        destructors.push(processor.onFork(async () => {
            this.pairs.clear();
            this.unusablePairs.clear();
            this.lastUpdated.clear();
        }));

        return (): any => destructors.map(fn => fn());
    }

    private async fillPair(db: ContractDBTransaction, pair: string): Promise<boolean> {
        if (this.unusablePairs.has(pair)) {
            return false;
        }

        const name = decodeDatabaseName(pair);
        const resp = await this.connection.chain.rpc.get_table_rows({
            json: true, code: this.args.delphioracle_account, scope: this.args.delphioracle_account,
            table: 'pairs', lower_bound: name, upper_bound: name
        });

        if (resp.rows.length === 0) {
            logger.warn('DelphiOracle: no pair found for a datapoint, ignoring its medians', { pair });
            this.unusablePairs.add(pair);

            return false;
        }

        return this.savePair(db, resp.rows[0]);
    }

    private async savePair(db: ContractDBTransaction, row: PairsTableRow): Promise<boolean> {
        const name = encodeDatabaseName(row.name);

        if (this.pairs.has(name)) {
            return true;
        }

        const data = this.getDatabaseRow(row);

        if (!data) {
            this.unusablePairs.add(name);

            return false;
        }

        this.pairs.add(name);
        this.unusablePairs.delete(name);

        await db.replace('delphioracle_pairs', data, ['contract', 'delphi_pair_name'], ['median']);

        return true;
    }

    // A price is wrong with any precision but the real one, so a pair that does
    // not fit the columns is left out as a whole.
    private getDatabaseRow(table: PairsTableRow): PairRow | null {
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
            contract: this.args.delphioracle_account,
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
}
