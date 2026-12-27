import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import {
    createActionTrace,
    createBlock,
    createContractRow,
    createMockModuleLoader,
    createMockNotifier,
    createProcessorTestContext,
    createTestTransaction,
    createTx,
    processContractRow,
} from '../../test-helper';
import { configProcessor } from './config';
import { saleProcessor } from './sales';
import DataProcessor, { ProcessingState } from '../../../processor';
import { ContractDBTransaction } from '../../../database';
import { ConfigTableRow } from '../types/tables';
import { marketDissolvesBundles } from '../legacy-bundles';
import AtomicMarketHandler, { SaleState } from '../index';

const MARKET_CONTRACT = 'atomicmarket';
const READER_NAME = 'test-reader';
const ASSETS_CONTRACT = 'atomicassets';

function createConfigValue(version: string): ConfigTableRow {
    return {
        sale_counter: '0',
        auction_counter: '0',
        minimum_bid_increase: 0.1,
        minimum_auction_duration: 3600,
        maximum_auction_duration: 2592000,
        auction_reset_duration: 120,
        supported_tokens: [],
        supported_symbol_pairs: [],
        maker_market_fee: 0.01,
        taker_market_fee: 0.01,
        version,
        atomicassets_account: ASSETS_CONTRACT,
        delphioracle_account: 'delphioracle',
    };
}

function createMockCore(version: string, markerBlock: number | null): any {
    return {
        args: {
            atomicmarket_account: MARKET_CONTRACT,
            atomicassets_account: ASSETS_CONTRACT,
            delphioracle_account: 'delphioracle',
        },
        config: createConfigValue(version),
        v2MarkerBlock: markerBlock,
        replacedSymbolPairs: [],
    };
}

async function storeOraclePair(client: Client, name: string): Promise<void> {
    await client.query(
        'INSERT INTO delphioracle_pairs (contract, delphi_pair_name, median, median_precision, base_symbol, base_precision, quote_symbol, quote_precision, updated_at_block, updated_at_time) ' +
            'VALUES (\'delphioracle\', $1, 500, 4, \'WAX\', 8, \'USD\', 2, 1, 1) ON CONFLICT DO NOTHING',
        [name]
    );
}

describe('configProcessor v2 legacy bundle marker', () => {
    let client: Client;
    let processor: DataProcessor;
    let db: ContractDBTransaction;
    let destroyProcessor: () => any;

    beforeAll(async () => {
        const ctx = createProcessorTestContext();
        client = ctx.client;
        await client.connect();
    });

    afterAll(async () => {
        await client.end();
    });

    beforeEach(async () => {
        await client.query('BEGIN');
        await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
        processor = new DataProcessor(ProcessingState.HEAD, createMockModuleLoader());
        db = createTestTransaction(client);
        destroyProcessor = null;
    });

    afterEach(async () => {
        if (destroyProcessor) {
            destroyProcessor();
        }
        await client.query('ROLLBACK');
    });

    async function seedConfigRow(version: string, markerBlock: number | null): Promise<void> {
        await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
        await client.query(
            'INSERT INTO atomicmarket_config (' +
                'market_contract, assets_contract, delphi_contract, version, maker_market_fee, taker_market_fee, ' +
                'minimum_auction_duration, maximum_auction_duration, minimum_bid_increase, auction_reset_duration, v2_marker_block' +
            ') VALUES ($1, $2, $3, $4, 0.01, 0.01, 3600, 2592000, 0.1, 120, $5)',
            [MARKET_CONTRACT, ASSETS_CONTRACT, 'delphioracle', version, markerBlock]
        );
    }

    async function readMarker(): Promise<any> {
        const result = await client.query(
            'SELECT v2_marker_block FROM atomicmarket_config WHERE market_contract = $1',
            [MARKET_CONTRACT]
        );

        return result.rows[0].v2_marker_block;
    }

    async function applyDelta(core: any, version: string, block: any): Promise<void> {
        if (destroyProcessor) {
            destroyProcessor();
        }

        processor = new DataProcessor(ProcessingState.HEAD, createMockModuleLoader());
        destroyProcessor = configProcessor(core, processor);
        await processContractRow(
            processor, db, block,
            createContractRow(MARKET_CONTRACT, 'config', createConfigValue(version), true)
        );
    }

    for (const buffered of [false, true]) {
        for (const seeded of [false, true]) {
            it(`retains replayed token and pair catalogs (${buffered ? 'buffered' : 'direct'}, ${seeded ? 'RPC seeded' : 'new entries'})`, async () => {
                await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
                await client.query('DELETE FROM atomicmarket_tokens WHERE market_contract = $1', [MARKET_CONTRACT]);
                await client.query('DELETE FROM atomicmarket_symbol_pairs WHERE market_contract = $1', [MARKET_CONTRACT]);
                await storeOraclePair(client, 'waxusd');
                const populated = {
                    ...createConfigValue('1.2.2'),
                    supported_tokens: [{ token_contract: 'eosio.token', token_symbol: '8,WAX' }],
                    supported_symbol_pairs: [{
                        listing_symbol: '2,USD', settlement_symbol: '8,WAX',
                        delphi_pair_name: 'waxusd', invert_delphi_pair: true,
                    }],
                };
                const empty = createConfigValue('1.2.2');
                const core = createMockCore('1.2.2', null);
                core.connection = { chain: { rpc: { get_table_rows: async () => ({ rows: [seeded ? populated : empty] }) } } };
                // Exercise the real startup seed before moving backwards through history.
                await AtomicMarketHandler.prototype.init.call(core, client as any);
                if (buffered) db.enableWriteBuffer();
                destroyProcessor = configProcessor(core, processor);
                for (const value of [empty, populated, empty, populated]) {
                    await processContractRow(processor, db, createBlock(), createContractRow(MARKET_CONTRACT, 'config', value, true));
                }
                // query() flushes the real catch-up buffer, including repeated additions.
                const tokens = await db.query('SELECT token_contract, token_symbol, token_precision FROM atomicmarket_tokens WHERE market_contract = $1', [MARKET_CONTRACT]);
                const pairs = await db.query('SELECT listing_symbol, settlement_symbol, delphi_pair_name, invert_delphi_pair FROM atomicmarket_symbol_pairs WHERE market_contract = $1', [MARKET_CONTRACT]);
                expect(tokens.rows).to.deep.equal([{ token_contract: 'eosio.token', token_symbol: 'WAX', token_precision: 8 }]);
                expect(pairs.rows).to.deep.equal([{ listing_symbol: 'USD', settlement_symbol: 'WAX', delphi_pair_name: 'waxusd', invert_delphi_pair: true }]);
                expect(core.config).to.equal(populated);
            });
        }
    }

    it('writes the marker at the block of the first v2 config delta', async () => {
        // Case 1: a reader syncing a chain still on v1 reaches the flip. Everything
        // before this block keeps the v1 recording, everything from it does not.
        await seedConfigRow('1.2.2', null);
        const core = createMockCore('1.2.2', null);
        const block = createBlock();

        await applyDelta(core, '2.0.0', block);

        expect(Number(await readMarker())).to.equal(block.block_num);
        expect(core.v2MarkerBlock).to.equal(block.block_num);
    });

    it('writes no marker for a v1 config delta', async () => {
        await seedConfigRow('1.2.2', null);
        const core = createMockCore('1.2.2', null);

        await applyDelta(core, '1.2.3', createBlock());

        expect(await readMarker()).to.be.null;
        expect(core.v2MarkerBlock).to.be.null;
    });

    it('lets the canonical delta set the marker after a fork orphans the first one', async () => {
        // The marker write goes through the reversible path, so a fork that
        // orphans the flip block takes the marker with it. Left behind, it would
        // point at a block that is no longer history.
        await seedConfigRow('1.2.2', null);
        const core = createMockCore('1.2.2', null);
        const orphanedBlock = createBlock();
        const canonicalBlock = createBlock();

        try {
            // Head-mode transactions, so db.update writes the rollback log.
            db = createTestTransaction(client, READER_NAME, orphanedBlock.block_num);
            await applyDelta(core, '2.0.0', orphanedBlock);
            expect(Number(await readMarker())).to.equal(orphanedBlock.block_num);

            destroyProcessor();
            destroyProcessor = null;
            await db.rollbackReversibleBlocks(orphanedBlock.block_num);

            expect(await readMarker()).to.be.null;

            db = createTestTransaction(client, READER_NAME, canonicalBlock.block_num);
            await applyDelta(core, '2.0.0', canonicalBlock);

            expect(Number(await readMarker())).to.equal(canonicalBlock.block_num);
            expect(core.v2MarkerBlock).to.equal(canonicalBlock.block_num);
        } finally {
            // rollbackReversibleBlocks commits its chunks, so the fixtures this
            // test wrote are already durable and the afterEach rollback cannot
            // reach them. Close whatever transaction it left open, clear them for
            // real, then reopen one for that rollback to land on.
            await client.query('COMMIT');
            await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
            await client.query('DELETE FROM reversible_blocks WHERE reader = $1', [READER_NAME]);
            await client.query('BEGIN');
        }
    });

    it('follows the rollback in memory when the canonical branch carries no config delta', async () => {
        // The orphaned branch carried the only v2 delta. Nothing later triggers
        // the read-back, so the fork hook is what keeps the handler's copy of the
        // row from outliving the rollback.
        await seedConfigRow('1.2.2', null);
        const core = createMockCore('1.2.2', null);
        const orphanedBlock = createBlock();

        try {
            db = createTestTransaction(client, READER_NAME, orphanedBlock.block_num);
            await applyDelta(core, '2.0.0', orphanedBlock);

            expect(Number(await readMarker())).to.equal(orphanedBlock.block_num);
            expect(core.v2MarkerBlock).to.equal(orphanedBlock.block_num);
            expect(core.config.version).to.equal('2.0.0');

            await db.rollbackReversibleBlocks(orphanedBlock.block_num);
            // What the receiver does next, before it processes the replacement block.
            await processor.notifyFork(db);

            expect(await readMarker()).to.be.null;
            expect(core.v2MarkerBlock).to.be.null;
            expect(core.config.version).to.equal('1.2.2');
            // The gate a canonical action after the fork would be judged by.
            expect(marketDissolvesBundles({
                version: core.config.version,
                markerBlock: core.v2MarkerBlock,
                blockNum: orphanedBlock.block_num + 1
            })).to.be.false;
        } finally {
            await client.query('COMMIT');
            await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
            await client.query('DELETE FROM reversible_blocks WHERE reader = $1', [READER_NAME]);
            await client.query('BEGIN');
        }
    });

    it('re-syncs the in-memory marker from the row rather than trusting the last write', async () => {
        // A rollback does not reach into memory, so the processor reads the row.
        const storedMarker = 700;
        await seedConfigRow('2.0.0', storedMarker);
        const core = createMockCore('2.0.0', 999999);

        await applyDelta(core, '2.0.0', createBlock());

        expect(core.v2MarkerBlock).to.equal(storedMarker);
    });

    it('leaves an established marker where it is when a later v2 delta arrives', async () => {
        const flipBlock = 500;
        await seedConfigRow('2.0.0', flipBlock);
        const core = createMockCore('2.0.0', flipBlock);

        await applyDelta(core, '2.1.0', createBlock());

        expect(Number(await readMarker())).to.equal(flipBlock);
        expect(core.v2MarkerBlock).to.equal(flipBlock);
    });
});

describe('configProcessor supported_tokens contract updates', () => {
    let client: Client;
    let processor: DataProcessor;
    let db: ContractDBTransaction;
    let destroyProcessor: () => any;

    beforeAll(async () => {
        const ctx = createProcessorTestContext();
        client = ctx.client;
        await client.connect();
    });

    afterAll(async () => {
        await client.end();
    });

    beforeEach(async () => {
        await client.query('BEGIN');
        await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
        processor = new DataProcessor(ProcessingState.HEAD, createMockModuleLoader());
        db = createTestTransaction(client);
        destroyProcessor = null;
    });

    afterEach(async () => {
        if (destroyProcessor) {
            destroyProcessor();
        }
        await client.query('ROLLBACK');
    });

    async function readTokens(): Promise<any[]> {
        const result = await db.query(
            'SELECT token_contract, token_symbol, token_precision FROM atomicmarket_tokens ' +
                'WHERE market_contract = $1 ORDER BY token_symbol',
            [MARKET_CONTRACT]
        );
        return result.rows;
    }

    for (const buffered of [false, true]) {
        it(`updates token_contract in place when supported_tokens length is unchanged (${buffered ? 'buffered' : 'direct'})`, async () => {
            await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM atomicmarket_tokens WHERE market_contract = $1', [MARKET_CONTRACT]);
            const before = {
                ...createConfigValue('1.3.4'),
                supported_tokens: [
                    { token_contract: 'eosio.token', token_symbol: '4,XPR' },
                    { token_contract: 'tokencreate', token_symbol: '8,CYPHR' },
                ],
            };
            const after = {
                ...createConfigValue('1.3.4'),
                supported_tokens: [
                    { token_contract: 'eosio.token', token_symbol: '4,XPR' },
                    { token_contract: 'cyphrcoin', token_symbol: '8,CYPHR' },
                ],
            };
            const core = createMockCore('1.3.4', null);
            core.connection = { chain: { rpc: { get_table_rows: async () => ({ rows: [before] }) } } };
            await AtomicMarketHandler.prototype.init.call(core, client as any);
            if (buffered) db.enableWriteBuffer();
            destroyProcessor = configProcessor(core, processor);

            await processContractRow(processor, db, createBlock(), createContractRow(MARKET_CONTRACT, 'config', after, true));

            expect(await readTokens()).to.deep.equal([
                { token_contract: 'cyphrcoin', token_symbol: 'CYPHR', token_precision: 8 },
                { token_contract: 'eosio.token', token_symbol: 'XPR', token_precision: 4 },
            ]);
            expect(core.config.supported_tokens).to.deep.equal(after.supported_tokens);
        });
    }

    it('reconciles token_contract during fresh startup seeding when a catalog row already exists', async () => {
        await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
        await client.query('DELETE FROM atomicmarket_tokens WHERE market_contract = $1', [MARKET_CONTRACT]);
        await client.query(
            'INSERT INTO atomicmarket_tokens (market_contract, token_contract, token_symbol, token_precision) ' +
                'VALUES ($1, $2, $3, $4)',
            [MARKET_CONTRACT, 'tokencreate', 'CYPHR', 8]
        );
        const head = {
            ...createConfigValue('1.3.4'),
            supported_tokens: [{ token_contract: 'cyphrcoin', token_symbol: '8,CYPHR' }],
        };
        const core = createMockCore('1.3.4', null);
        core.connection = { chain: { rpc: { get_table_rows: async () => ({ rows: [head] }) } } };

        await AtomicMarketHandler.prototype.init.call(core, client as any);

        expect(await readTokens()).to.deep.equal([
            { token_contract: 'cyphrcoin', token_symbol: 'CYPHR', token_precision: 8 },
        ]);
    });

    it('reverts token_contract on fork rollback, reloads core.config.supported_tokens, and applies the canonical swap', async () => {
        await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
        await client.query('DELETE FROM atomicmarket_tokens WHERE market_contract = $1', [MARKET_CONTRACT]);
        const initial = {
            ...createConfigValue('1.3.4'),
            supported_tokens: [
                { token_contract: 'eosio.token', token_symbol: '4,XPR' },
                { token_contract: 'tokencreate', token_symbol: '8,CYPHR' },
            ],
        };
        const swapped = {
            ...createConfigValue('1.3.4'),
            supported_tokens: [
                { token_contract: 'eosio.token', token_symbol: '4,XPR' },
                { token_contract: 'cyphrcoin', token_symbol: '8,CYPHR' },
            ],
        };
        const core = createMockCore('1.3.4', null);
        core.connection = { chain: { rpc: { get_table_rows: async () => ({ rows: [initial] }) } } };
        const orphanedBlock = createBlock();
        const canonicalBlock = createBlock();

        try {
            await AtomicMarketHandler.prototype.init.call(core, client as any);
            db = createTestTransaction(client, READER_NAME, orphanedBlock.block_num);
            destroyProcessor = configProcessor(core, processor);

            await processContractRow(processor, db, orphanedBlock, createContractRow(MARKET_CONTRACT, 'config', swapped, true));
            expect(await readTokens()).to.deep.equal([
                { token_contract: 'cyphrcoin', token_symbol: 'CYPHR', token_precision: 8 },
                { token_contract: 'eosio.token', token_symbol: 'XPR', token_precision: 4 },
            ]);

            await db.rollbackReversibleBlocks(orphanedBlock.block_num);
            await processor.notifyFork(db);

            expect(await readTokens()).to.deep.equal([
                { token_contract: 'eosio.token', token_symbol: 'XPR', token_precision: 4 },
                { token_contract: 'tokencreate', token_symbol: 'CYPHR', token_precision: 8 },
            ].sort((a, b) => a.token_symbol.localeCompare(b.token_symbol)));
            expect(core.config.supported_tokens.find((t: any) => t.token_symbol === '8,CYPHR')).to.deep.equal({
                token_contract: 'tokencreate',
                token_symbol: '8,CYPHR',
            });

            // Now the canonical swap arrives and must apply rather than being skipped as a no-op.
            db = createTestTransaction(client, READER_NAME, canonicalBlock.block_num);
            await processContractRow(processor, db, canonicalBlock, createContractRow(MARKET_CONTRACT, 'config', swapped, true));

            expect(await readTokens()).to.deep.equal([
                { token_contract: 'cyphrcoin', token_symbol: 'CYPHR', token_precision: 8 },
                { token_contract: 'eosio.token', token_symbol: 'XPR', token_precision: 4 },
            ]);
        } finally {
            await client.query('COMMIT');
            await client.query('DELETE FROM atomicmarket_tokens WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
            await client.query('DELETE FROM reversible_blocks WHERE reader = $1', [READER_NAME]);
            await client.query('BEGIN');
        }
    });

    it('updates token_contract reversibly when a removed symbol is re-added under a new contract', async () => {
        await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
        await client.query('DELETE FROM atomicmarket_tokens WHERE market_contract = $1', [MARKET_CONTRACT]);
        const initial = {
            ...createConfigValue('1.3.4'),
            supported_tokens: [
                { token_contract: 'eosio.token', token_symbol: '4,XPR' },
                { token_contract: 'tokencreate', token_symbol: '8,CYPHR' },
            ],
        };
        const removed = {
            ...createConfigValue('1.3.4'),
            supported_tokens: [{ token_contract: 'eosio.token', token_symbol: '4,XPR' }],
        };
        const readded = {
            ...createConfigValue('1.3.4'),
            supported_tokens: [
                { token_contract: 'eosio.token', token_symbol: '4,XPR' },
                { token_contract: 'cyphrcoin', token_symbol: '8,CYPHR' },
            ],
        };
        const core = createMockCore('1.3.4', null);
        core.connection = { chain: { rpc: { get_table_rows: async () => ({ rows: [initial] }) } } };
        const removeBlock = createBlock();
        const readdBlock = createBlock();

        try {
            await AtomicMarketHandler.prototype.init.call(core, client as any);
            db = createTestTransaction(client, READER_NAME, removeBlock.block_num);
            destroyProcessor = configProcessor(core, processor);

            await processContractRow(processor, db, removeBlock, createContractRow(MARKET_CONTRACT, 'config', removed, true));
            expect(await readTokens()).to.deep.equal([
                { token_contract: 'eosio.token', token_symbol: 'XPR', token_precision: 4 },
                { token_contract: 'tokencreate', token_symbol: 'CYPHR', token_precision: 8 },
            ].sort((a, b) => a.token_symbol.localeCompare(b.token_symbol)));

            db = createTestTransaction(client, READER_NAME, readdBlock.block_num);
            await processContractRow(processor, db, readdBlock, createContractRow(MARKET_CONTRACT, 'config', readded, true));
            expect(await readTokens()).to.deep.equal([
                { token_contract: 'cyphrcoin', token_symbol: 'CYPHR', token_precision: 8 },
                { token_contract: 'eosio.token', token_symbol: 'XPR', token_precision: 4 },
            ]);

            await db.rollbackReversibleBlocks(readdBlock.block_num);
            await processor.notifyFork(db);
            expect(await readTokens()).to.deep.equal([
                { token_contract: 'eosio.token', token_symbol: 'XPR', token_precision: 4 },
                { token_contract: 'tokencreate', token_symbol: 'CYPHR', token_precision: 8 },
            ].sort((a, b) => a.token_symbol.localeCompare(b.token_symbol)));
        } finally {
            await client.query('COMMIT');
            await client.query('DELETE FROM atomicmarket_tokens WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
            await client.query('DELETE FROM reversible_blocks WHERE reader = $1', [READER_NAME]);
            await client.query('BEGIN');
        }
    });
});

describe('configProcessor supported_symbol_pairs reconciliation', () => {
    let client: Client;
    let processor: DataProcessor;
    let db: ContractDBTransaction;
    let destroyProcessor: () => any;

    beforeAll(async () => {
        const ctx = createProcessorTestContext();
        client = ctx.client;
        await client.connect();
    });

    afterAll(async () => {
        await client.end();
    });

    beforeEach(async () => {
        await client.query('BEGIN');
        await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
        for (const name of ['waxpusd', 'usdwaxp', 'waxpeur']) {
            await storeOraclePair(client, name);
        }
        processor = new DataProcessor(ProcessingState.HEAD, createMockModuleLoader());
        db = createTestTransaction(client);
        destroyProcessor = null;
    });

    afterEach(async () => {
        if (destroyProcessor) {
            destroyProcessor();
        }
        await client.query('ROLLBACK');
    });

    async function readPairs(): Promise<any[]> {
        const result = await db.query(
            'SELECT listing_symbol, settlement_symbol, delphi_contract, delphi_pair_name, invert_delphi_pair ' +
                'FROM atomicmarket_symbol_pairs WHERE market_contract = $1 ORDER BY listing_symbol, settlement_symbol',
            [MARKET_CONTRACT]
        );
        return result.rows;
    }

    for (const buffered of [false, true]) {
        it(`deletes removed pairs on deldelphi while retaining remaining pairs (${buffered ? 'buffered' : 'direct'})`, async () => {
            await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM atomicmarket_symbol_pairs WHERE market_contract = $1', [MARKET_CONTRACT]);
            const before = {
                ...createConfigValue('2.2.0'),
                supported_symbol_pairs: [
                    { listing_symbol: '2,USD', settlement_symbol: '8,WAX', delphi_pair_name: 'waxpusd', invert_delphi_pair: false },
                    { listing_symbol: '2,EUR', settlement_symbol: '8,WAX', delphi_pair_name: 'waxpeur', invert_delphi_pair: false },
                ],
            };
            const after = {
                ...createConfigValue('2.2.0'),
                supported_symbol_pairs: [
                    { listing_symbol: '2,USD', settlement_symbol: '8,WAX', delphi_pair_name: 'waxpusd', invert_delphi_pair: false },
                ],
            };
            const core = createMockCore('2.2.0', null);
            core.connection = { chain: { rpc: { get_table_rows: async () => ({ rows: [before] }) } } };
            await AtomicMarketHandler.prototype.init.call(core, client as any);
            if (buffered) db.enableWriteBuffer();
            destroyProcessor = configProcessor(core, processor);

            await processContractRow(processor, db, createBlock(), createContractRow(MARKET_CONTRACT, 'config', after, true));

            expect(await readPairs()).to.deep.equal([
                {
                    listing_symbol: 'USD',
                    settlement_symbol: 'WAX',
                    delphi_contract: 'delphioracle',
                    delphi_pair_name: 'waxpusd',
                    invert_delphi_pair: false,
                },
            ]);
            expect(core.config.supported_symbol_pairs).to.deep.equal(after.supported_symbol_pairs);
        });
    }

    for (const buffered of [false, true]) {
        it(`updates pair mapping in place when supported_symbol_pairs length is unchanged (${buffered ? 'buffered' : 'direct'})`, async () => {
            await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM atomicmarket_symbol_pairs WHERE market_contract = $1', [MARKET_CONTRACT]);
            await storeOraclePair(client, 'usdwaxp');
            const before = {
                ...createConfigValue('2.2.0'),
                supported_symbol_pairs: [
                    { listing_symbol: '2,USD', settlement_symbol: '8,WAX', delphi_pair_name: 'waxpusd', invert_delphi_pair: false },
                ],
            };
            const after = {
                ...createConfigValue('2.2.0'),
                supported_symbol_pairs: [
                    { listing_symbol: '2,USD', settlement_symbol: '8,WAX', delphi_pair_name: 'usdwaxp', invert_delphi_pair: true },
                ],
            };
            const core = createMockCore('2.2.0', null);
            core.connection = { chain: { rpc: { get_table_rows: async () => ({ rows: [before] }) } } };
            await AtomicMarketHandler.prototype.init.call(core, client as any);
            if (buffered) db.enableWriteBuffer();
            destroyProcessor = configProcessor(core, processor);

            await processContractRow(processor, db, createBlock(), createContractRow(MARKET_CONTRACT, 'config', after, true));

            expect(await readPairs()).to.deep.equal([
                {
                    listing_symbol: 'USD',
                    settlement_symbol: 'WAX',
                    delphi_contract: 'delphioracle',
                    delphi_pair_name: 'usdwaxp',
                    invert_delphi_pair: true,
                },
            ]);
        });
    }

    it('reconciles symbol pair mapping during fresh startup seeding when a pair row already exists', async () => {
        await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
        await client.query('DELETE FROM atomicmarket_symbol_pairs WHERE market_contract = $1', [MARKET_CONTRACT]);
        await client.query(
            'INSERT INTO atomicmarket_symbol_pairs (market_contract, listing_symbol, settlement_symbol, delphi_contract, delphi_pair_name, invert_delphi_pair) ' +
                'VALUES ($1, $2, $3, $4, $5, $6)',
            [MARKET_CONTRACT, 'USD', 'WAX', 'delphioracle', 'oldpair', false]
        );
        const head = {
            ...createConfigValue('2.2.0'),
            supported_symbol_pairs: [
                { listing_symbol: '2,USD', settlement_symbol: '8,WAX', delphi_pair_name: 'waxpusd', invert_delphi_pair: true },
            ],
        };
        const core = createMockCore('2.2.0', null);
        core.connection = { chain: { rpc: { get_table_rows: async () => ({ rows: [head] }) } } };

        await AtomicMarketHandler.prototype.init.call(core, client as any);

        expect(await readPairs()).to.deep.equal([
            {
                listing_symbol: 'USD',
                settlement_symbol: 'WAX',
                delphi_contract: 'delphioracle',
                delphi_pair_name: 'waxpusd',
                invert_delphi_pair: true,
            },
        ]);
    });

    it('restores a deleted symbol pair on fork rollback, reloads core.config.supported_symbol_pairs, and applies the canonical delete', async () => {
        await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
        await client.query('DELETE FROM atomicmarket_symbol_pairs WHERE market_contract = $1', [MARKET_CONTRACT]);
        const initial = {
            ...createConfigValue('2.2.0'),
            supported_symbol_pairs: [
                { listing_symbol: '2,USD', settlement_symbol: '8,WAX', delphi_pair_name: 'waxpusd', invert_delphi_pair: false },
            ],
        };
        const removed = {
            ...createConfigValue('2.2.0'),
            supported_symbol_pairs: [],
        };
        const core = createMockCore('2.2.0', null);
        core.connection = { chain: { rpc: { get_table_rows: async () => ({ rows: [initial] }) } } };
        const orphanedBlock = createBlock();
        const canonicalBlock = createBlock();

        try {
            await client.query(
                'INSERT INTO delphioracle_pairs (contract, delphi_pair_name, median, median_precision, base_symbol, base_precision, quote_symbol, quote_precision, updated_at_block, updated_at_time) ' +
                    'VALUES ($1, $2, 500, 4, \'WAX\', 8, \'USD\', 2, 1, 1) ON CONFLICT DO NOTHING',
                ['delphioracle', 'waxpusd']
            );
            await AtomicMarketHandler.prototype.init.call(core, client as any);
            db = createTestTransaction(client, READER_NAME, orphanedBlock.block_num);
            destroyProcessor = configProcessor(core, processor);

            await processContractRow(processor, db, orphanedBlock, createContractRow(MARKET_CONTRACT, 'config', removed, true));
            expect(await readPairs()).to.deep.equal([]);

            await db.rollbackReversibleBlocks(orphanedBlock.block_num);
            await processor.notifyFork(db);

            expect(await readPairs()).to.deep.equal([
                {
                    listing_symbol: 'USD',
                    settlement_symbol: 'WAX',
                    delphi_contract: 'delphioracle',
                    delphi_pair_name: 'waxpusd',
                    invert_delphi_pair: false,
                },
            ]);
            expect(core.config.supported_symbol_pairs).to.deep.equal([
                {
                    listing_symbol: 'X,USD',
                    settlement_symbol: 'X,WAX',
                    invert_delphi_pair: false,
                    delphi_pair_name: 'waxpusd',
                },
            ]);

            db = createTestTransaction(client, READER_NAME, canonicalBlock.block_num);
            await processContractRow(processor, db, canonicalBlock, createContractRow(MARKET_CONTRACT, 'config', removed, true));
            expect(await readPairs()).to.deep.equal([]);
        } finally {
            await client.query('COMMIT');
            await client.query('DELETE FROM atomicmarket_symbol_pairs WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM delphioracle_pairs WHERE contract = $1', ['delphioracle']);
            await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
            await client.query('DELETE FROM reversible_blocks WHERE reader = $1', [READER_NAME]);
            await client.query('BEGIN');
        }
    });
});

describe('configProcessor symbol pairs across a commit batch', () => {
    const SALE_ID = '700001';
    const LISTING_PRICE = 1000;
    const MEDIAN = '500';
    // LISTING_PRICE at MEDIAN through each mapping, with the precisions seeded below.
    const PRICE_DIRECT = '20000000000';
    const PRICE_INVERTED = '50000000';

    const direct = { listing_symbol: '2,USD', settlement_symbol: '8,WAX', delphi_pair_name: 'waxpusd', invert_delphi_pair: false };
    const inverted = { listing_symbol: '2,USD', settlement_symbol: '8,WAX', delphi_pair_name: 'usdwaxp', invert_delphi_pair: true };
    const other = { listing_symbol: '2,EUR', settlement_symbol: '8,WAX', delphi_pair_name: 'waxpeur', invert_delphi_pair: false };

    let client: Client;
    let processor: DataProcessor;
    let db: ContractDBTransaction;
    let core: any;
    let destructors: Array<() => any>;

    beforeAll(async () => {
        const ctx = createProcessorTestContext();
        client = ctx.client;
        await client.connect();
    });

    afterAll(async () => {
        await client.end();
    });

    beforeEach(async () => {
        await client.query('BEGIN');
        await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
        await client.query('DELETE FROM atomicmarket_symbol_pairs WHERE market_contract = $1', [MARKET_CONTRACT]);
        await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
        await client.query(
            'INSERT INTO delphioracle_pairs (contract, delphi_pair_name, median, median_precision, base_symbol, base_precision, quote_symbol, quote_precision, updated_at_block, updated_at_time) ' +
                'VALUES (\'delphioracle\', \'waxpusd\', 500, 4, \'WAX\', 8, \'USD\', 2, 1, 1), ' +
                '(\'delphioracle\', \'waxpeur\', 500, 4, \'WAX\', 8, \'EUR\', 2, 1, 1), ' +
                '(\'delphioracle\', \'usdwaxp\', 500, 4, \'USD\', 2, \'WAX\', 8, 1, 1) ON CONFLICT DO NOTHING'
        );
        destructors = [];
    });

    afterEach(async () => {
        destructors.map(fn => fn());
        await client.query('ROLLBACK');
    });

    function config(...pairs: any[]): ConfigTableRow {
        return { ...createConfigValue('2.2.0'), supported_symbol_pairs: pairs };
    }

    async function start(initial: ConfigTableRow, buffered: boolean, currentBlock?: number): Promise<void> {
        processor = new DataProcessor(buffered ? ProcessingState.CATCHUP : ProcessingState.HEAD, createMockModuleLoader());
        db = createTestTransaction(client, READER_NAME, currentBlock);
        if (buffered) db.enableWriteBuffer();
        core = createMockCore('2.2.0', null);
        core.connection = { chain: { rpc: { get_table_rows: async () => ({ rows: [initial] }) } } };
        await AtomicMarketHandler.prototype.init.call(core, client as any);
        destructors.push(configProcessor(core, processor), saleProcessor(core, processor, createMockNotifier()));
    }

    async function listSale(saleId: string, listingSymbol: string = 'USD'): Promise<void> {
        await client.query(
            'INSERT INTO atomicmarket_sales (market_contract, sale_id, seller, listing_price, listing_symbol, settlement_symbol, ' +
                'assets_contract, offer_id, maker_marketplace, collection_name, collection_fee, state, updated_at_block, updated_at_time, created_at_block, created_at_time) ' +
                'VALUES ($1, $2, \'seller\', $3, $4, \'WAX\', $5, 1, \'\', \'collection\', 0.05, $6, 1, 1, 1, 1)',
            [MARKET_CONTRACT, saleId, LISTING_PRICE, listingSymbol, ASSETS_CONTRACT, SaleState.LISTED.valueOf()]
        );
    }

    // The receiver queues the traces of a block before its table rows.
    function queueConfig(block: any, value: ConfigTableRow): void {
        processor.processContractRow(block, createContractRow(MARKET_CONTRACT, 'config', value, true));
    }

    function queuePurchase(block: any, saleId: string): void {
        processor.processActionTrace(block, createTx(), createActionTrace(MARKET_CONTRACT, 'purchasesale', {
            buyer: 'buyer1111111', sale_id: saleId, intended_delphi_median: MEDIAN, taker_marketplace: '',
        }));
    }

    async function readPairNames(): Promise<string[]> {
        const result = await db.query(
            'SELECT delphi_pair_name FROM atomicmarket_symbol_pairs WHERE market_contract = $1 ORDER BY delphi_pair_name', [MARKET_CONTRACT]
        );
        return result.rows.map((row: any) => row.delphi_pair_name);
    }

    async function readSale(saleId: string): Promise<any> {
        const result = await db.query(
            'SELECT state, final_price FROM atomicmarket_sales WHERE market_contract = $1 AND sale_id = $2', [MARKET_CONTRACT, saleId]
        );
        return result.rows[0];
    }

    for (const buffered of [false, true]) {
        const mode = buffered ? 'buffered' : 'direct';

        it(`keeps a pair added after another config change of the batch (${mode})`, async () => {
            await start(config(direct), buffered);
            await listSale(SALE_ID, 'EUR');

            queueConfig(createBlock(), config(direct));
            queueConfig(createBlock(), config(direct, other));
            await processor.executeHeadQueue(db);
            expect(await readPairNames()).to.deep.equal(['waxpeur', 'waxpusd']);

            queuePurchase(createBlock(), SALE_ID);
            await processor.executeHeadQueue(db);
            expect(await readSale(SALE_ID)).to.deep.equal({ state: SaleState.SOLD.valueOf(), final_price: PRICE_DIRECT });
        });

        it(`keeps a pair removed and added back in the batch (${mode})`, async () => {
            await start(config(direct), buffered);

            queueConfig(createBlock(), config());
            queueConfig(createBlock(), config(direct));
            await processor.executeHeadQueue(db);

            expect(await readPairNames()).to.deep.equal(['waxpusd']);
        });

        it(`prices a sale of the batch with the pair a later block removes (${mode})`, async () => {
            await start(config(direct), buffered);
            await listSale(SALE_ID);

            queuePurchase(createBlock(), SALE_ID);
            queueConfig(createBlock(), config());
            await processor.executeHeadQueue(db);

            expect(await readSale(SALE_ID)).to.deep.equal({ state: SaleState.SOLD.valueOf(), final_price: PRICE_DIRECT });
            expect(await readPairNames()).to.deep.equal([]);
        });

        it(`prices each sale of the batch with the mapping of its own block (${mode})`, async () => {
            await start(config(direct), buffered);
            for (const id of ['700001', '700002', '700003', '700004']) {
                await listSale(id);
            }

            queuePurchase(createBlock(), '700001');

            const remapBlock = createBlock();
            queuePurchase(remapBlock, '700002');
            queueConfig(remapBlock, config(inverted));

            queuePurchase(createBlock(), '700003');
            queueConfig(createBlock(), config(direct));
            queuePurchase(createBlock(), '700004');
            await processor.executeHeadQueue(db);

            expect((await readSale('700001')).final_price).to.equal(PRICE_DIRECT);
            expect((await readSale('700002')).final_price).to.equal(PRICE_DIRECT);
            expect((await readSale('700003')).final_price).to.equal(PRICE_INVERTED);
            expect((await readSale('700004')).final_price).to.equal(PRICE_DIRECT);
            expect(await readPairNames()).to.deep.equal(['waxpusd']);
        });
    }

    it('prices a sale with the new mapping in a later batch', async () => {
        await start(config(direct), false);
        await listSale(SALE_ID);

        const remapBlock = createBlock();
        queueConfig(remapBlock, config(inverted));
        await processor.executeHeadQueue(db);
        expect(core.replacedSymbolPairs).to.deep.equal([]);

        queuePurchase(createBlock(), SALE_ID);
        await processor.executeHeadQueue(db);

        expect((await readSale(SALE_ID)).final_price).to.equal(PRICE_INVERTED);
    });

    it('restores the mapping and the sale on fork rollback and prices the replayed sale with it', async () => {
        const orphanedBlock = createBlock();
        const wax = { token_contract: 'eosio.token', token_symbol: '8,WAX' };

        try {
            await start({ ...config(direct), supported_tokens: [wax] }, false, orphanedBlock.block_num);
            await listSale(SALE_ID);

            queuePurchase(orphanedBlock, SALE_ID);
            queueConfig(orphanedBlock, { ...config(inverted), supported_tokens: [wax] });
            await processor.executeHeadQueue(db);
            expect((await readSale(SALE_ID)).final_price).to.equal(PRICE_DIRECT);
            expect(await readPairNames()).to.deep.equal(['usdwaxp']);

            await db.rollbackReversibleBlocks(orphanedBlock.block_num);
            await processor.notifyFork(db);
            expect((await readSale(SALE_ID)).state).to.equal(SaleState.LISTED.valueOf());
            expect(await readPairNames()).to.deep.equal(['waxpusd']);

            queuePurchase({ ...orphanedBlock }, SALE_ID);
            await processor.executeHeadQueue(db);
            expect((await readSale(SALE_ID)).final_price).to.equal(PRICE_DIRECT);
        } finally {
            // rollbackReversibleBlocks commits, so the rows need an explicit cleanup.
            await client.query('ROLLBACK');
            await client.query('DELETE FROM atomicmarket_sales WHERE market_contract = $1 AND sale_id = $2', [MARKET_CONTRACT, SALE_ID]);
            await client.query('DELETE FROM atomicmarket_sales_filters_updates WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM atomicmarket_symbol_pairs WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM atomicmarket_tokens WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM delphioracle_pairs WHERE contract = \'delphioracle\'');
            await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
            await client.query('DELETE FROM reversible_blocks WHERE reader = $1', [READER_NAME]);
            await client.query('BEGIN');
        }
    });

    it('leaves settled sales and the final pairs unchanged when the batch is replayed', async () => {
        await start(config(direct), true);
        await listSale(SALE_ID);
        const saleBlock = createBlock();
        const blocks = [createBlock(), createBlock()];

        for (let run = 0; run < 2; run++) {
            queuePurchase(saleBlock, SALE_ID);
            queueConfig(blocks[0], config(inverted));
            queueConfig(blocks[1], config(inverted, other));
            await processor.executeHeadQueue(db);

            expect(await readSale(SALE_ID)).to.deep.equal({ state: SaleState.SOLD.valueOf(), final_price: PRICE_DIRECT });
            expect(await readPairNames()).to.deep.equal(['usdwaxp', 'waxpeur']);
        }
    });
});

describe('configProcessor symbol pairs with an oracle pair that is not stored', () => {
    const SALE_ID = '700010';
    const stored = { listing_symbol: '2,USD', settlement_symbol: '8,WAX', delphi_pair_name: 'waxpusd', invert_delphi_pair: false };
    const remapped = { ...stored, delphi_pair_name: 'usdwaxp', invert_delphi_pair: true };
    const added = { listing_symbol: '2,EUR', settlement_symbol: '8,WAX', delphi_pair_name: 'waxpeur', invert_delphi_pair: false };
    const chainPairs: Record<string, any> = {
        usdwaxp: { name: 'usdwaxp', base_symbol: '2,USD', quote_symbol: '8,WAX', quoted_precision: 4 },
        waxpeur: { name: 'waxpeur', base_symbol: '8,WAX', quote_symbol: '2,EUR', quoted_precision: 4 },
    };

    let client: Client;
    let processor: DataProcessor;
    let db: ContractDBTransaction;
    let core: any;
    let destructors: Array<() => any>;
    let reads: string[];
    let readPair: (name: string) => any;

    beforeAll(async () => {
        client = createProcessorTestContext().client;
        await client.connect();
    });

    afterAll(async () => {
        await client.end();
    });

    beforeEach(async () => {
        await client.query('BEGIN');
        await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
        await client.query('DELETE FROM atomicmarket_symbol_pairs WHERE market_contract = $1', [MARKET_CONTRACT]);
        await client.query('DELETE FROM delphioracle_pairs WHERE contract = \'delphioracle\'');
        await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
        await storeOraclePair(client, 'waxpusd');
        destructors = [];
        reads = [];
        readPair = (): any => ({ rows: [], more: false });
    });

    afterEach(async () => {
        destructors.map(fn => fn());
        await client.query('ROLLBACK');
    });

    function config(...pairs: any[]): ConfigTableRow {
        return { ...createConfigValue('2.2.0'), supported_symbol_pairs: pairs };
    }

    async function start(buffered: boolean, currentBlock?: number, initial: ConfigTableRow = config(stored)): Promise<void> {
        processor = new DataProcessor(buffered ? ProcessingState.CATCHUP : ProcessingState.HEAD, createMockModuleLoader());
        db = createTestTransaction(client, READER_NAME, currentBlock);
        if (buffered) db.enableWriteBuffer();
        core = createMockCore('2.2.0', null);
        core.connection = { chain: { rpc: {
            get_info: async () => ({ head_block_num: 100000000 }),
            get_table_rows: async (params: any) => {
                if (params.table === 'config') return { rows: [initial] };
                reads.push(params.lower_bound);
                return readPair(params.lower_bound);
            },
        } } };
        await AtomicMarketHandler.prototype.init.call(core, client as any);
        destructors.push(configProcessor(core, processor), saleProcessor(core, processor, createMockNotifier()));
    }

    function queueConfig(block: any, value: ConfigTableRow): void {
        processor.processContractRow(block, createContractRow(MARKET_CONTRACT, 'config', value, true));
    }

    // Runs the queue and the check that Postgres otherwise defers to the commit.
    async function execute(): Promise<void> {
        await processor.executeHeadQueue(db);
        await db.query('SET CONSTRAINTS atomicmarket_symbol_pairs_delphi_fkey IMMEDIATE');
        await db.query('SET CONSTRAINTS atomicmarket_symbol_pairs_delphi_fkey DEFERRED');
    }

    async function readMappings(): Promise<string[]> {
        const result = await db.query(
            'SELECT listing_symbol, delphi_pair_name, invert_delphi_pair FROM atomicmarket_symbol_pairs WHERE market_contract = $1 ORDER BY listing_symbol',
            [MARKET_CONTRACT]
        );
        return result.rows.map((row: any) => [row.listing_symbol, row.delphi_pair_name, row.invert_delphi_pair].join(':'));
    }

    async function readOraclePairs(): Promise<string[]> {
        const result = await db.query('SELECT delphi_pair_name FROM delphioracle_pairs WHERE contract = \'delphioracle\' ORDER BY 1');
        return result.rows.map((row: any) => row.delphi_pair_name);
    }

    async function settleSale(): Promise<string> {
        await client.query(
            'INSERT INTO atomicmarket_sales (market_contract, sale_id, seller, listing_price, listing_symbol, settlement_symbol, ' +
                'assets_contract, offer_id, maker_marketplace, collection_name, collection_fee, state, updated_at_block, updated_at_time, created_at_block, created_at_time) ' +
                'VALUES ($1, $2, \'seller\', 1000, \'USD\', \'WAX\', $3, 1, \'\', \'collection\', 0.05, $4, 1, 1, 1, 1)',
            [MARKET_CONTRACT, SALE_ID, ASSETS_CONTRACT, SaleState.LISTED.valueOf()]
        );
        processor.processActionTrace(createBlock(), createTx(), createActionTrace(MARKET_CONTRACT, 'purchasesale', {
            buyer: 'buyer1111111', sale_id: SALE_ID, intended_delphi_median: '500', taker_marketplace: '',
        }));
        await execute();
        const result = await db.query(
            'SELECT final_price FROM atomicmarket_sales WHERE market_contract = $1 AND sale_id = $2', [MARKET_CONTRACT, SALE_ID]
        );
        return result.rows[0].final_price;
    }

    for (const buffered of [false, true]) {
        const mode = buffered ? 'buffered' : 'direct';

        it(`reads the oracle pair from the chain and applies the change (${mode})`, async () => {
            readPair = (name): any => ({ rows: [chainPairs[name]], more: false });
            await start(buffered);

            queueConfig(createBlock(), config(remapped, added));
            queueConfig(createBlock(), config(remapped, added));
            await execute();

            expect(await readMappings()).to.deep.equal(['EUR:waxpeur:false', 'USD:usdwaxp:true']);
            expect(await readOraclePairs()).to.deep.equal(['usdwaxp', 'waxpeur', 'waxpusd']);
            expect(reads).to.deep.equal(['usdwaxp', 'waxpeur']);
            expect(await settleSale()).to.equal('50000000');
        });

        it(`keeps the stored mapping when the chain does not have the oracle pair (${mode})`, async () => {
            await start(buffered);

            queueConfig(createBlock(), config(remapped, added));
            await execute();

            expect(await readMappings()).to.deep.equal(['USD:waxpusd:false']);
            expect(await readOraclePairs()).to.deep.equal(['waxpusd']);
            expect(await settleSale()).to.equal('20000000000');

            // A later change to a pair that exists is still applied.
            readPair = (name): any => ({ rows: [chainPairs[name]], more: false });
            queueConfig(createBlock(), config(stored, added));
            await execute();
            expect(await readMappings()).to.deep.equal(['EUR:waxpeur:false', 'USD:waxpusd:false']);
        });
    }

    it('does not read the chain for an oracle pair that is stored', async () => {
        await start(false);

        queueConfig(createBlock(), config({ ...stored, invert_delphi_pair: true }));
        await execute();

        expect(await readMappings()).to.deep.equal(['USD:waxpusd:true']);
        expect(reads).to.deep.equal([]);
    });

    it('fails when the chain read fails and leaves the mapping unchanged', async () => {
        readPair = (): any => { throw new Error('HTTP 503'); };
        await start(false);

        queueConfig(createBlock(), config(remapped));
        let error: any;
        try {
            await processor.executeHeadQueue(db);
        } catch (e) {
            error = e;
        }

        expect(error?.message).to.equal('HTTP 503');
        expect(await readMappings()).to.deep.equal(['USD:waxpusd:false']);
    });

    it('restores the mapping on fork rollback, keeps the oracle pair and applies the replayed change', async () => {
        const orphanedBlock = createBlock();
        const initial = { ...config(stored), supported_tokens: [{ token_contract: 'eosio.token', token_symbol: '8,WAX' }] };

        try {
            readPair = (name): any => ({ rows: [chainPairs[name]], more: false });
            await start(false, orphanedBlock.block_num, initial);

            queueConfig(orphanedBlock, { ...initial, supported_symbol_pairs: [remapped] });
            await execute();
            expect(await readMappings()).to.deep.equal(['USD:usdwaxp:true']);

            await db.rollbackReversibleBlocks(orphanedBlock.block_num);
            await processor.notifyFork(db);
            expect(await readMappings()).to.deep.equal(['USD:waxpusd:false']);
            expect(await readOraclePairs()).to.deep.equal(['usdwaxp', 'waxpusd']);

            queueConfig({ ...orphanedBlock }, { ...initial, supported_symbol_pairs: [remapped] });
            await execute();
            expect(await readMappings()).to.deep.equal(['USD:usdwaxp:true']);
            expect(reads).to.deep.equal(['usdwaxp']);
        } finally {
            // rollbackReversibleBlocks commits, so the rows need an explicit cleanup.
            await client.query('ROLLBACK');
            await client.query('DELETE FROM atomicmarket_symbol_pairs WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM atomicmarket_tokens WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM delphioracle_pairs WHERE contract = \'delphioracle\'');
            await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
            await client.query('DELETE FROM reversible_blocks WHERE reader = $1', [READER_NAME]);
            await client.query('BEGIN');
        }
    });
});
