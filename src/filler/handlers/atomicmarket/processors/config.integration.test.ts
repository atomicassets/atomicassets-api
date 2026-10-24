import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import {
    createBlock,
    createContractRow,
    createMockModuleLoader,
    createProcessorTestContext,
    createTestTransaction,
    processContractRow,
} from '../../test-helper';
import { configProcessor } from './config';
import DataProcessor, { ProcessingState } from '../../../processor';
import { ContractDBTransaction } from '../../../database';
import { ConfigTableRow } from '../types/tables';
import { marketDissolvesBundles } from '../legacy-bundles';
import AtomicMarketHandler, { AtomicMarketUpdatePriority } from '../index';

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
    };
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

    it('runs symbol pair deletion at TABLE_CONFIG_CLEANUP priority strictly after ACTION_UPDATE_SALE in the same batch', async () => {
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
        await AtomicMarketHandler.prototype.init.call(core, client as any);
        destroyProcessor = configProcessor(core, processor);

        let pairsSeenAtSaleUpdate = -1;
        const removeHook = processor.onContractRow(
            MARKET_CONTRACT,
            'config',
            async (tx: ContractDBTransaction) => {
                const res = await tx.query(
                    'SELECT COUNT(*)::int AS cnt FROM atomicmarket_symbol_pairs WHERE market_contract = $1',
                    [MARKET_CONTRACT]
                );
                pairsSeenAtSaleUpdate = res.rows[0].cnt;
            },
            AtomicMarketUpdatePriority.ACTION_UPDATE_SALE.valueOf()
        );

        try {
            await processContractRow(processor, db, createBlock(), createContractRow(MARKET_CONTRACT, 'config', removed, true));
            expect(pairsSeenAtSaleUpdate).to.equal(1);
            expect(await readPairs()).to.deep.equal([]);
        } finally {
            removeHook();
        }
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
            await client.query('DELETE FROM delphioracle_pairs WHERE contract = $1 AND delphi_pair_name = $2', ['delphioracle', 'waxpusd']);
            await client.query('DELETE FROM atomicmarket_config WHERE market_contract = $1', [MARKET_CONTRACT]);
            await client.query('DELETE FROM reversible_queries WHERE reader = $1', [READER_NAME]);
            await client.query('DELETE FROM reversible_blocks WHERE reader = $1', [READER_NAME]);
            await client.query('BEGIN');
        }
    });
});
