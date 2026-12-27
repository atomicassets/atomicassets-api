import * as fs from 'fs';
import { PoolClient } from 'pg';

import { ContractHandler } from '../interfaces';
import logger from '../../../utils/winston';
import DataProcessor from '../../processor';
import { assetProcessor } from './processors/assets';
import Filler from '../../filler';
import { authorProcessor } from './processors/authors';
import { TokenConfigsTableRow } from './types/tables';
import { configProcessor } from './processors/config';
import { bridgeProcessor, ORIGINAL_MINTS_TABLE, originalMintsTableExists } from './processors/bridge';

const SIMPLEASSETS_BASE_PRIORITY = 0;

export enum SimpleAssetsUpdatePriority {
    INDEPENDENT = SIMPLEASSETS_BASE_PRIORITY + 10,
    TABLE_CONFIG = SIMPLEASSETS_BASE_PRIORITY + 10,
    TABLE_AUTHORS = SIMPLEASSETS_BASE_PRIORITY + 20,
    ACTION_MINT_ASSET = SIMPLEASSETS_BASE_PRIORITY + 50,
    ACTION_UPDATE_ASSET = SIMPLEASSETS_BASE_PRIORITY + 60,
    // After the mint priority flush, so a create and its bridge mint in one batch link to the numbered row.
    ACTION_LINK_BRIDGE_MINT = SIMPLEASSETS_BASE_PRIORITY + 70,
}

export type SimpleAssetsReaderArgs = {
    simpleassets_account: string,
    store_transfers: boolean,
    numbered_authors: string[],
    numbered_group_fields: string[],
    atomicassets_account?: string,
    bridge_account?: string,
};

function readStringList(args: {[key: string]: any}, name: string): string[] {
    const value = args[name] ?? [];

    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
        throw new Error('SimpleAssets: Argument ' + name + ' must be an array of strings');
    }

    return value;
}

export default class SimpleAssetsHandler extends ContractHandler {
    static handlerName = 'simpleassets';

    declare readonly args: SimpleAssetsReaderArgs;

    tokenconfigs: TokenConfigsTableRow;

    static async setup(client: PoolClient): Promise<boolean> {
        const existsQuery = await client.query(
            'SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2)',
            ['public', 'simpleassets_config']
        );

        if (!existsQuery.rows[0].exists) {
            logger.info('Could not find SimpleAssets tables. Create them now...');

            await client.query(fs.readFileSync('./definitions/tables/simpleassets_tables.sql', {
                encoding: 'utf8'
            }));

            logger.info('SimpleAssets tables successfully created');

            return true;
        }

        return false;
    }

    constructor(filler: Filler, args: {[key: string]: any}) {
        super(filler, args);

        if (typeof args.simpleassets_account !== 'string') {
            throw new Error('SimpleAssets: Argument missing in simpleassets handler: simpleassets_account');
        }

        this.args.numbered_authors = readStringList(args, 'numbered_authors');
        this.args.numbered_group_fields = readStringList(args, 'numbered_group_fields');

        const bridgeArgs = [args.bridge_account, args.atomicassets_account];

        if (bridgeArgs.some(value => value !== undefined) &&
            !bridgeArgs.every(value => typeof value === 'string' && value.length > 0)) {
            throw new Error(
                'SimpleAssets: set both bridge_account and atomicassets_account or neither, each as a non-empty string'
            );
        }

        if (!this.args.store_transfers) {
            logger.warn('SimpleAssets: disabled store_transfers');
        }
    }

    async init(client: PoolClient): Promise<void> {
        // The atomicassets handler owns the link table, so a database without it cannot take links.
        if (this.args.bridge_account && !(await originalMintsTableExists(client))) {
            throw new Error(
                'SimpleAssets: bridge_account is set but table ' + ORIGINAL_MINTS_TABLE +
                ' does not exist. Run the atomicassets handler on this database or remove bridge_account'
            );
        }

        const configQuery = await client.query(
            'SELECT * FROM simpleassets_config WHERE contract = $1',
            [this.args.simpleassets_account]
        );

        if (configQuery.rows.length === 0) {
            const tokenconfigsTable = await this.connection.chain.rpc.get_table_rows({
                json: true, code: this.args.simpleassets_account,
                scope: this.args.simpleassets_account, table: 'tokenconfigs'
            });

            if (tokenconfigsTable.rows.length === 0) {
                throw new Error('SimpleAssets: tokenconfigs table empty on ' + this.args.simpleassets_account);
            }

            if (tokenconfigsTable.rows[0].standard !== 'simpleassets') {
                throw new Error('SimpleAssets: Contract not deployed on ' + this.args.simpleassets_account);
            }

            this.tokenconfigs = {
                version: tokenconfigsTable.rows[0].version,
                standard: tokenconfigsTable.rows[0].standard
            };

            await client.query(
                'INSERT INTO simpleassets_config (contract, version) VALUES ($1, $2)',
                [this.args.simpleassets_account, tokenconfigsTable.rows[0].version]
            );
        } else {
            this.tokenconfigs = {
                version: configQuery.rows[0].version,
                standard: 'simpleassets'
            };
        }
    }

    async deleteDB(client: PoolClient): Promise<void> {
        const tables = [
            'simpleassets_assets', 'simpleassets_transfers', 'simpleassets_transfers_assets',
            'simpleassets_config', 'simpleassets_authors', 'simpleassets_card_totals'
        ];

        for (const table of tables) {
            await client.query(
                'DELETE FROM ' + client.escapeIdentifier(table) + ' WHERE contract = $1',
                [this.args.simpleassets_account]
            );
        }

        if (await originalMintsTableExists(client)) {
            await client.query(
                'DELETE FROM ' + client.escapeIdentifier(ORIGINAL_MINTS_TABLE) + ' WHERE original_contract = $1',
                [this.args.simpleassets_account]
            );
        }
    }

    async register(processor: DataProcessor): Promise<() => any> {
        const destructors: Array<() => any> = [];

        destructors.push(processor.registerContractLogs(this.args.simpleassets_account, ['createlog', 'burnlog']));
        destructors.push(assetProcessor(this, processor));
        destructors.push(authorProcessor(this, processor));
        destructors.push(configProcessor(this, processor));
        destructors.push(bridgeProcessor(this, processor));

        return (): any => destructors.map(fn => fn());
    }
}
