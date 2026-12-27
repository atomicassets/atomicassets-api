import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as sinon from 'sinon';
import { Client } from 'pg';
import { ABI, KeyType, PublicKey, Serializer } from '@wharfkit/antelope';
import { ObjectSchema, serialize } from '@atomichub/atomicassets';

import ConnectionManager from '../connections/manager';
import { connectionConfig, getTestPostgresConfig } from '../utils/test';
import logger from '../utils/logger';
import { getHandlers } from './handlers';
import { ModuleLoader } from './modules';
import StateReceiver from './receiver';

// Every case sends encoded blocks through the real receiver, the real handlers
// and Postgres, once per write path: head mode writes row by row and keeps a
// rollback log, catch-up mode buffers the rows and writes them in batches.

const READER = 'ingest-values-it';
const BLOCK = 421_413_700;
const ABI_BLOCK = 1000;
const ZERO = String.fromCharCode(0);
const LITERAL = String.fromCharCode(92) + 'u0000';

const ASSETS = 'ivassets';
const MARKET = 'ivmarket';
const TOOLS = 'ivtools';
const DROPS = 'ivdrops';
const PACKS = 'ivpacks';
const SIMPLE = 'ivsimple';
const ORACLE = 'ivoracle';
const ACCOUNTS = [ASSETS, MARKET, TOOLS, DROPS, PACKS, SIMPLE, ORACLE];

const USER = 'ivuser';
const COLLECTION = 'ivcollection';
const LONG_COLLECTION = 'iv.collectioj';
const LONG_AUTHOR = 'iv.newauthorj';
const STORED_LONG_AUTHOR = 'iv.newautho\u4f7f';

function buildAbi(structs: Record<string, string>, actions: string[], tables: string[] = []): ABI {
    return ABI.from({
        version: 'eosio::abi/1.1',
        structs: Object.entries(structs).map(([name, fields]) => ({
            name, base: '',
            fields: fields.split(', ').map(field => ({ name: field.split(' ')[0], type: field.split(' ')[1] })),
        })),
        actions: actions.map(name => ({ name, type: name, ricardian_contract: '' })),
        tables: tables.map(name => ({ name, type: name, index_type: 'i64', key_names: [], key_types: [] })),
        variants: [{ name: 'attr_value', types: ['uint64', 'string', 'string[]'] }],
    });
}

const ABIS: Record<string, ABI> = {
    [ASSETS]: buildAbi({
        attr: 'key string, value attr_value',
        format: 'name string, type string',
        logtransfer: 'collection_name name, from name, to name, asset_ids uint64[], memo string',
        lognewoffer: 'offer_id uint64, sender name, recipient name, sender_asset_ids uint64[], recipient_asset_ids uint64[], memo string',
        logmint: 'asset_id uint64, authorized_minter name, collection_name name, schema_name name, template_id int32, new_asset_owner name, immutable_data attr[], mutable_data attr[], backed_tokens asset[], immutable_template_data attr[]',
        setcoldata: 'collection_name name, data attr[]',
        createauswap: 'collection_name name, new_author name, owner bool',
        authorswaps: 'collection_name name, current_author name, new_author name, acceptance_date uint32',
        templates2: 'template_id int32, schema_name name, mutable_serialized_data uint8[]',
        collections: 'collection_name name, author name, allow_notify bool, authorized_accounts name[], notify_accounts name[], market_fee float64, serialized_data uint8[]',
        schemas: 'schema_name name, format format[]',
        templates: 'template_id int32, schema_name name, transferable bool, burnable bool, max_supply uint32, issued_supply uint32, immutable_serialized_data uint8[]',
    }, ['logtransfer', 'lognewoffer', 'logmint', 'setcoldata', 'createauswap'], ['collections', 'schemas', 'templates', 'templates2', 'authorswaps']),
    [MARKET]: buildAbi({
        pair: 'recipient name, weight uint32',
        lognewsale: 'sale_id uint64, seller name, asset_ids uint64[], listing_price asset, settlement_symbol symbol, maker_marketplace name, collection_name name, collection_fee float64',
        lognewtbuyo: 'buyoffer_id uint64, buyer name, price asset, template_id uint64, maker_marketplace name, collection_name name, collection_fee float64',
        lognewbuyo: 'buyoffer_id uint64, buyer name, recipient name, price asset, asset_ids uint64[], memo string, maker_marketplace name, collection_name name, collection_fee float64',
        lognewauct: 'auction_id uint64, seller name, asset_ids uint64[], starting_bid asset, duration uint32, end_time uint32, maker_marketplace name, collection_name name, collection_fee float64',
        declinebuyo: 'buyoffer_id uint64, decline_memo string',
        cancelsale: 'sale_id uint64',
        token: 'token_contract name, token_symbol symbol',
        symbolpair: 'listing_symbol symbol, settlement_symbol symbol, delphi_pair_name name, invert_delphi_pair bool',
        purchasesale: 'buyer name, sale_id uint64, intended_delphi_median uint64, taker_marketplace name',
        config: 'version string, sale_counter uint64, auction_counter uint64, minimum_bid_increase float64, minimum_auction_duration uint32, maximum_auction_duration uint32, auction_reset_duration uint32, supported_tokens token[], supported_symbol_pairs symbolpair[], maker_market_fee float64, taker_market_fee float64, atomicassets_account name, delphioracle_account name',
        royaltyconf: 'collection name, founders pair[], attribute_mode uint8, split_founders uint32, split_templates uint32, split_attributes uint32',
    }, ['lognewsale', 'lognewtbuyo', 'lognewbuyo', 'lognewauct', 'declinebuyo', 'cancelsale', 'purchasesale'], ['royaltyconf', 'config']),
    [TOOLS]: buildAbi({
        lognewlink: 'link_id uint64, creator name, key public_key, asset_ids uint64[], memo string',
    }, ['lognewlink']),
    [DROPS]: buildAbi({
        mint: 'template_id int32, tokens_to_back asset[]',
        lognewdrop: 'drop_id uint64, collection_name name, assets_to_mint mint[], listing_price asset, settlement_symbol symbol, price_recipient name, auth_required bool, max_claimable uint64, account_limit uint64, account_limit_cooldown uint32, start_time uint32, end_time uint32, display_data string',
        setdropdata: 'authorized_account name, drop_id uint64, display_data string',
        setdroplimit: 'authorized_account name, drop_id uint64, account_limit uint64, account_limit_cooldown uint32',
        triggerdrop: 'authorized_account name, drop_id uint64, recipient name, amount uint64, trigger_provider string, trigger_identifier string',
    }, ['lognewdrop', 'setdropdata', 'setdroplimit', 'triggerdrop']),
    [PACKS]: buildAbi({
        lognewpack: 'pack_id uint64, collection_name name, unlock_time uint32',
        packs: 'pack_id uint64, collection_name name, unlock_time uint32, pack_template_id int32, roll_counter uint64, display_data string',
    }, ['lognewpack'], ['packs']),
    [SIMPLE]: buildAbi({
        createlog: 'author name, category name, owner name, idata string, mdata string, assetid uint64, requireclaim bool',
        update: 'author name, owner name, assetid uint64, mdata string',
        changeauthor: 'author name, newauthor name, owner name, assetids uint64[], memo string',
        authors: 'author name, dappinfo string, fieldtypes string, priorityimg string',
    }, ['createlog', 'update', 'changeauthor'], ['authors']),
    [ORACLE]: buildAbi({
        pairs: 'active bool, bounty_awarded bool, bounty_edited_by_custodians bool, proposer name, name name, bounty_amount asset, approving_custodians name[], approving_oracles name[], base_symbol symbol, base_type uint16, base_contract name, quote_symbol symbol, quote_type uint16, quote_contract name, quoted_precision uint64',
        datapoints: 'id uint64, owner name, value uint64, median uint64, timestamp uint64',
    }, [], ['pairs', 'datapoints']),
};

const CONTRACTS = [
    { handler: 'atomicassets', args: { atomicassets_account: ASSETS, store_transfers: true, store_logs: true } },
    { handler: 'delphioracle', args: { delphioracle_account: ORACLE } },
    { handler: 'atomicmarket', args: { atomicmarket_account: MARKET, store_logs: true } },
    { handler: 'atomictools', args: { atomictools_account: TOOLS, store_logs: true } },
    { handler: 'atomicdropsx', args: { atomicdropsx_account: DROPS, atomicassets_account: ASSETS, store_logs: true } },
    { handler: 'atomicpacksx', args: { atomicpacksx_account: PACKS, atomicassets_account: ASSETS, store_logs: true } },
    { handler: 'simpleassets', args: { simpleassets_account: SIMPLE, store_transfers: true, numbered_authors: [USER], numbered_group_fields: ['cardid'] } },
];

const PAIR = {
    active: true, bounty_awarded: false, bounty_edited_by_custodians: false, proposer: USER, name: 'ivpair',
    bounty_amount: '0.0000 TOK', approving_custodians: [] as string[], approving_oracles: [] as string[],
    base_symbol: '4,TOK', base_type: 1, base_contract: 'ivtoken', quote_symbol: '2,USD', quote_type: 0,
    quote_contract: '', quoted_precision: '4',
};

type Trace = { account: string, name: string, data: Uint8Array, authorization: { actor: string, permission: string }[] };
type Row = { code: string, table: string, scope: string, value: Uint8Array };
type Mode = 'head' | 'catchup';
type Path = Mode | 'fork';

function encode(account: string, type: string, object: any, abi: ABI = ABIS[account]): Uint8Array {
    return Serializer.encode({ object, type, abi }).array;
}

function userAction(account: string, name: string, object: any): Trace {
    return { account, name, data: encode(account, name, object), authorization: [{ actor: USER, permission: 'active' }] };
}

function contractLog(account: string, name: string, object: any): Trace {
    return { ...userAction(account, name, object), authorization: [{ actor: account, permission: 'active' }] };
}

function tableRow(code: string, table: string, object: any, scope: string = code): Row {
    return { code, table, scope, value: encode(code, table, object) };
}

const attribute = (key: string, value: string): any => ({ key, value: ['string', value] });

const collectionRow = (name: string = COLLECTION, collectionName: string = 'plain'): Row => tableRow(ASSETS, 'collections', {
    collection_name: name, author: USER, allow_notify: true, authorized_accounts: [USER], notify_accounts: [], market_fee: 0,
    serialized_data: Array.from(serialize({ name: collectionName }, ObjectSchema([{ name: 'name', type: 'string' }]))),
});
const schemaRow = (extra: { name: string, type: string }[] = [], scope: string = COLLECTION): Row => tableRow(ASSETS, 'schemas', {
    schema_name: 'ivschema', format: [{ name: 'name', type: 'string' }, ...extra],
}, scope);
const templateRow = (name: string, scope: string = COLLECTION): Row => tableRow(ASSETS, 'templates', {
    template_id: 1, schema_name: 'ivschema', transferable: true, burnable: true, max_supply: 0, issued_supply: 0,
    immutable_serialized_data: Array.from(serialize({ name }, ObjectSchema([{ name: 'name', type: 'string' }]))),
}, scope);
const mintLog = (overrides: any = {}): Trace => contractLog(ASSETS, 'logmint', {
    asset_id: 11, authorized_minter: USER, collection_name: COLLECTION, schema_name: 'ivschema', template_id: -1,
    new_asset_owner: USER, immutable_data: [], mutable_data: [], backed_tokens: [], immutable_template_data: [], ...overrides,
});
const dropLog = (overrides: any = {}): Trace => contractLog(DROPS, 'lognewdrop', {
    drop_id: 1, collection_name: COLLECTION, assets_to_mint: [{ template_id: 1, tokens_to_back: [] }], listing_price: '1.0000 TOK',
    settlement_symbol: '4,TOK', price_recipient: USER, auth_required: false, max_claimable: 5, account_limit: 6,
    account_limit_cooldown: 0, start_time: 0, end_time: 0, display_data: '{}', ...overrides,
});
const saleData = {
    sale_id: 1, seller: USER, asset_ids: [11], listing_price: '1.0000 TOK', settlement_symbol: '4,TOK',
    maker_marketplace: '', collection_name: COLLECTION, collection_fee: 0,
};
const templateBuyofferData = {
    buyoffer_id: 1, buyer: USER, price: '1.0000 TOK', template_id: 1, maker_marketplace: '',
    collection_name: COLLECTION, collection_fee: 0,
};
const buyofferLog = (memo: string, assetIds: number[] = [11]): Trace => contractLog(MARKET, 'lognewbuyo', {
    buyoffer_id: 1, buyer: USER, recipient: USER, price: '1.0000 TOK', asset_ids: assetIds, memo,
    maker_marketplace: '', collection_name: COLLECTION, collection_fee: 0,
});
const linkLog = (assetIds: number[], memo: string = ''): Trace => contractLog(TOOLS, 'lognewlink', {
    link_id: 1, creator: USER, key: 'EOS6MRyAjQq8ud7hVNYcfnVPJqcVpscN5So8BhtHuGYqET5GDW5CV', asset_ids: assetIds, memo,
});
const createLog = (overrides: any = {}): Trace => contractLog(SIMPLE, 'createlog', {
    author: USER, category: 'cards', owner: USER, idata: '{}', mdata: '{}', assetid: 100, requireclaim: false, ...overrides,
});

describe('ingested values (live database)', { timeout: 60_000 }, () => {
    let connection: ConnectionManager;
    let raw: Client;
    let oraclePairs: any[];
    let symbolPairs: any[];

    beforeAll(async () => {
        connection = new ConnectionManager({ ...connectionConfig, postgres: getTestPostgresConfig() });
        raw = new Client(getTestPostgresConfig());
        await raw.connect();
    });

    afterAll(async () => {
        await clear();
        await raw.end();
        await connection.redis.disconnect();
        await connection.database.pool.end();
    });

    beforeEach(() => {
        oraclePairs = [];
        symbolPairs = [];
        sinon.stub(connection.chain.rpc as any, 'get_info').resolves({ last_irreversible_block_num: BLOCK - 400, head_block_num: BLOCK + 1_000_000 });
        sinon.stub(connection.chain.rpc as any, 'get_table_rows').callsFake(async (params: any) => {
            if (params.code === ORACLE) {
                const rows = oraclePairs.filter(pair => !params.lower_bound || pair.name === params.lower_bound);

                return { rows: rows.slice(0, params.limit ?? 10) };
            }

            if (params.table === 'tokenconfigs') {
                return { rows: [{ standard: params.code === SIMPLE ? 'simpleassets' : 'atomicassets', version: '1.3.1' }] };
            }

            return {
                rows: [{
                    version: '1.3.1', atomicassets_account: ASSETS, delphioracle_account: ORACLE, collection_format: [{ name: 'name', type: 'string' }],
                    supported_tokens: params.code === MARKET ? [{ token_contract: 'ivtoken', token_symbol: '4,TOK' }] : [],
                    supported_symbol_pairs: params.code === MARKET ? symbolPairs : [], maker_market_fee: 0.01, taker_market_fee: 0.01, minimum_auction_duration: 1,
                    maximum_auction_duration: 2, minimum_bid_increase: 0.1, auction_reset_duration: 1,
                }],
            };
        });
        sinon.stub(logger, 'warn');
        sinon.stub(logger, 'error');
    });

    afterEach(() => sinon.restore());

    async function clear(): Promise<void> {
        const columns = await raw.query(
            `SELECT c.table_name, c.column_name FROM information_schema.columns c
                JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
             WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.table_name !~ '_state_[0-9a-z]+$'
                AND c.column_name IN ('contract', 'market_contract', 'tools_contract', 'assets_contract', 'asset_contract', 'account')`
        );

        await raw.query('BEGIN');
        await raw.query('SET LOCAL session_replication_role = replica');
        for (const { table_name, column_name } of columns.rows) {
            await raw.query(`DELETE FROM "${table_name}" WHERE "${column_name}" = ANY($1)`, [ACCOUNTS]);
        }
        await raw.query('DELETE FROM reversible_queries WHERE reader = $1', [READER]);
        await raw.query('DELETE FROM reversible_blocks WHERE reader = $1', [READER]);
        await raw.query('DELETE FROM contract_readers WHERE name = $1', [READER]);
        await raw.query('COMMIT');
    }

    async function start(mode: Mode, marketAbi: ABI = ABIS[MARKET]): Promise<any> {
        await clear();

        for (const account of ACCOUNTS) {
            const abi = account === MARKET ? marketAbi : ABIS[account];
            await raw.query(
                'INSERT INTO contract_abis (account, abi, block_num, block_time) VALUES ($1, $2, $3, 0)',
                [account, Buffer.from(Serializer.encode({ object: abi, type: ABI }).array), ABI_BLOCK]
            );
        }

        await raw.query(
            'INSERT INTO contract_readers (name, block_num, block_time, live, updated) VALUES ($1, $2, 0, true, 0)',
            [READER, BLOCK - 1]
        );

        const filler: any = { connection, jobs: { add: (): void => undefined }, shouldDeferDrain: (): boolean => false, reader: { name: READER } };
        const handlers = getHandlers(JSON.parse(JSON.stringify(CONTRACTS)), filler);
        const client = await connection.database.begin();
        try {
            for (const handler of handlers) {
                await handler.init(client);
            }
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        } finally {
            client.release();
        }

        const ship = sinon.stub(connection, 'createShipConnection')
            .returns({ on: (): void => undefined, stopProcessing: (): void => undefined } as any);
        const receiver: any = new StateReceiver({
            name: READER, start_block: 1, stop_block: 0, irreversible_only: false, db_group_blocks: 25,
            ship_prefetch_blocks: 100, ship_min_block_confirmation: 75, ship_ds_queue_size: 250,
            modules: [], contracts: CONTRACTS,
        } as any, connection, handlers, new ModuleLoader([]));
        ship.restore();
        filler.reader = receiver;

        for (const handler of handlers) {
            await handler.register(receiver.processor, receiver.notifier);
        }

        receiver.testMode = mode;
        receiver.collectedBlocks = mode === 'head' ? 0 : 24;
        receiver.currentBlock = BLOCK - 1;
        // Catch-up saves the position of a commit without rows only every 500 blocks.
        receiver.lastBlockUpdate = BLOCK - 501;
        receiver.lastIrreversibleBlock = BLOCK - 400;

        return receiver;
    }

    async function send(receiver: any, traces: Trace[], rows: Row[], blockNum: number = BLOCK, branch: string = '0'): Promise<void> {
        const head = receiver.testMode === 'head';
        const id = branch + blockNum.toString(16).padStart(63, '0');

        await receiver.consume({
            this_block: { block_num: blockNum, block_id: id },
            head: { block_num: head ? blockNum : blockNum + 5000, block_id: 'f'.repeat(64) },
            last_irreversible: { block_num: head ? BLOCK - 300 : blockNum + 4000, block_id: 'e'.repeat(64) },
            prev_block: { block_num: blockNum - 1, block_id: 'd'.repeat(64) },
            block: { block_num: blockNum, block_id: id, timestamp: '2023-01-01T00:00:00.000' },
            traces: [['transaction_trace_v0', {
                id: 'a'.repeat(64), status: 0, cpu_usage_us: 1, net_usage_words: 1,
                action_traces: traces.map((trace, index) => ['action_trace_v1', {
                    action_ordinal: index + 1, creator_action_ordinal: 0, receiver: trace.account,
                    receipt: ['action_receipt_v0', { global_sequence: String(blockNum * 1000 + index) }], account_ram_deltas: [],
                    act: { account: trace.account, name: trace.name, authorization: trace.authorization, data: trace.data },
                }]),
            }]],
            deltas: [['table_delta_v0', {
                name: 'contract_row',
                rows: rows.map(row => ({ present: 1, data: ['contract_row_v0', { ...row, primary_key: '1', payer: USER }] })),
            }]],
        });
        await receiver.dsQueue.onIdle();
    }

    async function expectCheckpoint(receiver: any, blockNum: number): Promise<void> {
        const failure = (logger.error as sinon.SinonStub).getCalls().flatMap(call => call.args).filter(arg => arg instanceof Error).pop();
        expect(receiver.queueStopped, String(failure)).to.equal(false);

        const reader = await raw.query('SELECT block_num FROM contract_readers WHERE name = $1', [READER]);
        expect(Number(reader.rows[0].block_num)).to.equal(blockNum);
    }

    async function expectNotCommitted(receiver: any): Promise<void> {
        expect(receiver.queueStopped).to.equal(true);

        const reader = await raw.query('SELECT block_num FROM contract_readers WHERE name = $1', [READER]);
        expect(Number(reader.rows[0].block_num)).to.equal(BLOCK - 1);
    }

    /**
     * Runs one case in head mode, in catch-up mode, and in head mode with the
     * same block replaced by a fork. Each must store the expected rows.
     */
    function stores(title: string, traces: () => Trace[], rows: () => Row[], query: string, expected: any[], paths: Path[] = ['head', 'catchup', 'fork']): void {
        for (const path of paths) {
            it(title + ' (' + path + ')', async () => {
                const receiver = await start(path === 'catchup' ? 'catchup' : 'head');

                await send(receiver, traces(), rows());
                await expectCheckpoint(receiver, BLOCK);

                if (path === 'fork') {
                    await send(receiver, [], [], BLOCK + 1);
                    await send(receiver, traces(), rows(), BLOCK, '1');
                    await expectCheckpoint(receiver, BLOCK);
                }

                const result = await raw.query(query);
                expect(result.rows).to.deep.equal(expected);
            });
        }
    }

    const sales = 'SELECT seller FROM atomicmarket_sales WHERE market_contract = \'' + MARKET + '\'';

    describe('actions outside the contract ABI', () => {
        for (const mode of ['head', 'catchup'] as const) {
            for (const [label, authorization] of [['another account', [{ actor: USER, permission: 'active' }]], ['nobody', []]] as const) {
                it('leaves out a trace with the authorization of ' + label + ' (' + mode + ')', async () => {
                    const receiver = await start(mode);

                    await send(receiver, [
                        { account: MARKET, name: 'logroydust', data: new Uint8Array(), authorization: [...authorization] },
                        { account: MARKET, name: 'regroyrecv', data: new Uint8Array([1, 2]), authorization: [...authorization] },
                        contractLog(MARKET, 'lognewsale', saleData),
                    ], []);

                    await expectCheckpoint(receiver, BLOCK);
                    expect((await raw.query(sales)).rows).to.deep.equal([{ seller: USER }]);
                });
            }

            it('compares with the current ABI of a contract without a recorded one (' + mode + ')', async () => {
                const receiver = await start(mode);
                await raw.query('DELETE FROM contract_abis WHERE account = $1', [MARKET]);
                sinon.stub(connection.chain.rpc as any, 'get_abi').resolves({ account_name: MARKET, abi: ABIS[MARKET] });
                const unlisted = (): Trace => ({ account: MARKET, name: 'regroyrecv', data: new Uint8Array([1, 2]), authorization: [{ actor: USER, permission: 'active' }] });

                await send(receiver, [unlisted(), contractLog(MARKET, 'lognewsale', saleData)], []);
                await expectCheckpoint(receiver, BLOCK);

                receiver.collectedBlocks = mode === 'head' ? 0 : 24;
                await send(receiver, [unlisted()], [], BLOCK + 1);
                expect(receiver.queueStopped).to.equal(false);
                expect(receiver.currentBlock).to.equal(BLOCK + 1);
                expect((await raw.query(sales)).rows).to.deep.equal([{ seller: USER }]);
            });

            it('leaves no action out on the ground of a later recorded ABI (' + mode + ')', async () => {
                const receiver = await start(mode);
                await raw.query('UPDATE contract_abis SET block_num = $2 WHERE account = $1', [MARKET, BLOCK + 10]);

                await send(receiver, [{ account: MARKET, name: 'regroyrecv', data: new Uint8Array([1, 2]), authorization: [{ actor: USER, permission: 'active' }] }], []);

                await expectNotCommitted(receiver);
            });

            it('does not leave out a trace with the authorization of the contract (' + mode + ')', async () => {
                const withoutSale = ABI.from(JSON.parse(JSON.stringify(ABIS[MARKET])));
                withoutSale.actions = withoutSale.actions.filter(action => String(action.name) !== 'lognewsale');
                const receiver = await start(mode, withoutSale);

                await send(receiver, [contractLog(MARKET, 'lognewsale', saleData)], []);

                await expectNotCommitted(receiver);
            });
        }
    });

    describe('log actions that a contract sends to itself', () => {
        const contractLogs: [string, string, any][] = [
            [MARKET, 'lognewtbuyo', templateBuyofferData],
            [MARKET, 'lognewsale', saleData],
            [ASSETS, 'logtransfer', { collection_name: COLLECTION, from: USER, to: USER, asset_ids: [1], memo: '' }],
            [DROPS, 'lognewdrop', null],
            [PACKS, 'lognewpack', { pack_id: 1, collection_name: COLLECTION, unlock_time: 0 }],
            [TOOLS, 'lognewlink', null],
            [SIMPLE, 'createlog', null],
        ];
        const build = (account: string, name: string, data: any): Trace => data
            ? contractLog(account, name, data)
            : { [DROPS]: dropLog(), [TOOLS]: linkLog([1]), [SIMPLE]: createLog() }[account];

        for (const mode of ['head', 'catchup'] as const) {
            for (const [account, name, data] of contractLogs) {
                it('ignores ' + name + ' without the authorization of the contract (' + mode + ')', async () => {
                    const receiver = await start(mode);
                    const trace = build(account, name, data);

                    await send(receiver, [
                        { ...trace, authorization: [{ actor: USER, permission: 'active' }] },
                        { ...trace, authorization: [] },
                        { ...trace, authorization: [], data: new Uint8Array() },
                        { ...trace, authorization: [{ actor: USER, permission: 'active' }], data: new Uint8Array([255, 255, 255]) },
                    ], []);

                    await expectCheckpoint(receiver, BLOCK);
                    const stored = await raw.query(
                        `SELECT (SELECT COUNT(*)::int FROM contract_traces WHERE account = ANY($1))
                            + (SELECT COUNT(*)::int FROM atomicmarket_sales WHERE market_contract = ANY($1))
                            + (SELECT COUNT(*)::int FROM atomicmarket_template_buyoffers WHERE market_contract = ANY($1))
                            + (SELECT COUNT(*)::int FROM atomicassets_transfers WHERE contract = ANY($1))
                            + (SELECT COUNT(*)::int FROM atomicdropsx_drops WHERE contract = ANY($1))
                            + (SELECT COUNT(*)::int FROM atomictools_links WHERE tools_contract = ANY($1))
                            + (SELECT COUNT(*)::int FROM simpleassets_assets WHERE contract = ANY($1)) AS total`, [ACCOUNTS]
                    );
                    expect(stored.rows[0].total).to.equal(0);
                });
            }

            it('stores a log that carries the authorization of the contract next to another one (' + mode + ')', async () => {
                const receiver = await start(mode);
                const trace = contractLog(MARKET, 'lognewtbuyo', templateBuyofferData);
                trace.authorization.unshift({ actor: USER, permission: 'active' });

                await send(receiver, [trace], []);

                await expectCheckpoint(receiver, BLOCK);
                const offers = await raw.query('SELECT buyer FROM atomicmarket_template_buyoffers WHERE market_contract = $1', [MARKET]);
                expect(offers.rows).to.deep.equal([{ buyer: USER }]);
            });

            it('needs data that matches the ABI for a log of the contract (' + mode + ')', async () => {
                const receiver = await start(mode);

                await send(receiver, [{ ...contractLog(MARKET, 'lognewtbuyo', templateBuyofferData), data: new Uint8Array([1]) }], []);

                await expectNotCommitted(receiver);
            });
        }
    });

    describe('text without zero bytes', () => {
        const text = 'a' + ZERO + 'b' + LITERAL + 'c';
        const clean = 'a b' + LITERAL + 'c';

        stores('transfer memo',
            () => [contractLog(ASSETS, 'logtransfer', { collection_name: COLLECTION, from: USER, to: 'ivother', asset_ids: [1], memo: text })],
            () => [], 'SELECT memo FROM atomicassets_transfers WHERE contract = \'' + ASSETS + '\'', [{ memo: clean }]);

        stores('offer memo',
            () => [contractLog(ASSETS, 'lognewoffer', { offer_id: 1, sender: USER, recipient: 'ivother', sender_asset_ids: [1], recipient_asset_ids: [], memo: text })],
            () => [], 'SELECT memo FROM atomicassets_offers WHERE contract = \'' + ASSETS + '\'', [{ memo: clean }]);

        stores('buy offer memo and decline memo',
            () => [buyofferLog(text), userAction(MARKET, 'declinebuyo', { buyoffer_id: 1, decline_memo: text })],
            () => [], 'SELECT memo, decline_memo FROM atomicmarket_buyoffers WHERE market_contract = \'' + MARKET + '\'', [{ memo: clean, decline_memo: clean }]);

        stores('gift link memo', () => [linkLog([1], text)], () => [],
            'SELECT memo FROM atomictools_links WHERE tools_contract = \'' + TOOLS + '\'', [{ memo: clean }]);

        stores('drop display data', () => [dropLog({ display_data: text })], () => [],
            'SELECT display_data FROM atomicdropsx_drops WHERE contract = \'' + DROPS + '\'', [{ display_data: clean }]);

        stores('changed drop display data',
            () => [dropLog(), userAction(DROPS, 'setdropdata', { authorized_account: USER, drop_id: 1, display_data: text })], () => [],
            'SELECT display_data FROM atomicdropsx_drops WHERE contract = \'' + DROPS + '\'', [{ display_data: clean }]);

        stores('pack display data', () => [],
            () => [tableRow(PACKS, 'packs', { pack_id: 1, collection_name: COLLECTION, unlock_time: 0, pack_template_id: -1, roll_counter: 0, display_data: text })],
            'SELECT display_data FROM atomicpacksx_packs WHERE contract = \'' + PACKS + '\'', [{ display_data: clean }]);

        stores('collection data', () => [], () => [collectionRow(COLLECTION, text)],
            'SELECT data->>\'name\' AS name FROM atomicassets_collections WHERE contract = \'' + ASSETS + '\'', [{ name: clean }]);

        it('stored log of an action', async () => {
            const receiver = await start('head');

            await send(receiver, [
                userAction(ASSETS, 'setcoldata', { collection_name: COLLECTION, data: [attribute('name', text), attribute(text, 'v')] }),
            ], [collectionRow()]);

            await expectCheckpoint(receiver, BLOCK);
            const logs = await raw.query('SELECT metadata->\'data\' AS data FROM contract_traces WHERE account = $1', [ASSETS]);
            expect(logs.rows).to.deep.equal([{ data: [attribute('name', clean), attribute(clean, 'v')] }]);
        });

        stores('schema attribute names', () => [],
            () => [collectionRow(), schemaRow([{ name: text, type: 'string' }])],
            'SELECT to_jsonb(format) AS format FROM atomicassets_schemas WHERE contract = \'' + ASSETS + '\'',
            [{ format: [{ name: 'name', type: 'string' }, { name: clean, type: 'string' }] }]);

        stores('template name', () => [], () => [collectionRow(), schemaRow(), templateRow(text)],
            'SELECT immutable_data->>\'name\' AS name FROM atomicassets_templates WHERE contract = \'' + ASSETS + '\'', [{ name: clean }]);

        stores('asset data',
            () => [mintLog({ immutable_data: [attribute(text, text), { key: 'list', value: ['string[]', [text]] }] })],
            () => [collectionRow(), schemaRow()],
            'SELECT immutable_data FROM atomicassets_assets WHERE contract = \'' + ASSETS + '\'', [{ immutable_data: { [clean]: clean, list: [clean] } }]);

        stores('nested author and asset json of simpleassets',
            () => [createLog({ mdata: JSON.stringify({ [text]: { deep: [text] } }), idata: '{"half":"\\ud800","pair":"\\ud83d\\ude00"}' })],
            () => [tableRow(SIMPLE, 'authors', { author: USER, dappinfo: JSON.stringify({ name: text }), fieldtypes: 'null', priorityimg: '[]' })],
            `SELECT a.mutable_data, a.immutable_data, u.dappinfo, u.fieldtypes FROM simpleassets_assets a
                JOIN simpleassets_authors u ON u.contract = a.contract WHERE a.contract = '${SIMPLE}'`,
            [{
                mutable_data: { [clean]: { deep: [clean] } }, immutable_data: { half: '\ufffd', pair: '\u{1f600}' },
                dappinfo: { name: clean }, fieldtypes: {},
            }]);
    });

    describe('long names and keys', () => {
        // Printable text without repeated parts.
        let seed = 1;
        const long = Array.from({ length: 6000 }, () => {
            seed = (seed * 48271) % 2147483647;

            return String.fromCharCode(0x21 + seed % 94);
        }).join('');

        stores('template names', () => [], () => [
            collectionRow(), schemaRow(), templateRow(long),
            tableRow(ASSETS, 'templates2', {
                template_id: 1, schema_name: 'ivschema',
                mutable_serialized_data: Array.from(serialize({ name: long }, ObjectSchema([{ name: 'name', type: 'string' }]))),
            }, COLLECTION),
        ], `SELECT immutable_data->>'name' AS name, mutable_data->>'name' AS mutable_name
            FROM atomicassets_templates WHERE contract = '${ASSETS}'`, [{ name: long, mutable_name: long }]);

        stores('collection name', () => [], () => [collectionRow(COLLECTION, long)],
            'SELECT data->>\'name\' AS name FROM atomicassets_collections WHERE contract = \'' + ASSETS + '\'', [{ name: long }]);

        // Compressed point, presence flag, then the length and the text of the domain.
        const keyBytes = Buffer.concat([
            Buffer.from([2]), Buffer.alloc(32, 7), Buffer.from([1, 0x80 | (long.length & 0x7f), long.length >> 7]), Buffer.from(long),
        ]);
        const key = PublicKey.from({ type: KeyType.WA, compressed: keyBytes });

        stores('link key', () => [contractLog(TOOLS, 'lognewlink', { link_id: 1, creator: USER, key, asset_ids: [1], memo: '' })], () => [],
            'SELECT key_type, key_data FROM atomictools_links WHERE tools_contract = \'' + TOOLS + '\'', [{ key_type: 2, key_data: keyBytes }]);
    });

    describe('json of any depth', () => {
        stores('stores an empty object for very deep json',
            () => [createLog({ idata: '{"a":' + '['.repeat(20_000) + ']'.repeat(20_000) + '}', mdata: '{"name":"kept"}' })], () => [],
            'SELECT immutable_data, mutable_data FROM simpleassets_assets WHERE contract = \'' + SIMPLE + '\'',
            [{ immutable_data: {}, mutable_data: { name: 'kept' } }]);

        stores('numbers a card whose group field is an object',
            () => [createLog({ mdata: '{"cardid":{"toString":1,"valueOf":1}}' })], () => [],
            'SELECT mutable_data FROM simpleassets_assets WHERE contract = \'' + SIMPLE + '\'',
            [{ mutable_data: { cardid: { toString: 1, valueOf: 1 } } }]);

        const groups = 'SELECT mutable_data->>\'cardid\' IS NOT NULL AS stored, mint_group, mint_number FROM simpleassets_assets WHERE contract = \'' + SIMPLE + '\'';

        for (const [label, value, group] of [
            ['a list', [1], '1'], ['a longer list', ['a', 'b'], 'a,b'], ['an object', { x: 1 }, '[object Object]'],
        ] as const) {
            stores('keeps the group of a card whose group field is ' + label,
                () => [createLog({ mdata: JSON.stringify({ cardid: value }) })], () => [],
                groups, [{ stored: true, mint_group: JSON.stringify(['cards', group]), mint_number: null }]);
        }
    });

    describe('stored maximum of numbers', () => {
        const max = '18446744073709551615';
        const stored = '9223372036854775807';

        stores('drop limits', () => [dropLog({ max_claimable: max, account_limit: max })], () => [],
            'SELECT max_claimable, account_limit FROM atomicdropsx_drops WHERE contract = \'' + DROPS + '\'',
            [{ max_claimable: stored, account_limit: stored }]);

        stores('changed account limit',
            () => [dropLog(), userAction(DROPS, 'setdroplimit', { authorized_account: USER, drop_id: 1, account_limit: max, account_limit_cooldown: 0 })],
            () => [], 'SELECT max_claimable, account_limit FROM atomicdropsx_drops WHERE contract = \'' + DROPS + '\'',
            [{ max_claimable: '5', account_limit: stored }]);

        stores('claim amount',
            () => [dropLog(), userAction(DROPS, 'triggerdrop', { authorized_account: USER, drop_id: 1, recipient: USER, amount: max, trigger_provider: '', trigger_identifier: '' })],
            () => [], 'SELECT amount, total_price FROM atomicdropsx_claims WHERE contract = \'' + DROPS + '\'',
            [{ amount: stored, total_price: stored }]);
    });

    describe('names of 13 characters', () => {
        const short = LONG_COLLECTION.slice(0, 11);
        const oneCharacter = 'left(collection_name, 11) AS prefix, length(collection_name) AS length';

        stores('keeps two collections with the same first 12 characters apart',
            () => [mintLog({ collection_name: LONG_COLLECTION })],
            () => ['iv.collectio', LONG_COLLECTION, 'iv.collectioi'].map(name => collectionRow(name))
                .concat([schemaRow([], LONG_COLLECTION), templateRow('long', LONG_COLLECTION)]),
            `SELECT (SELECT COUNT(DISTINCT collection_name)::int FROM atomicassets_collections WHERE contract = '${ASSETS}') AS collections,
                a.collection_name = c.collection_name AND t.collection_name = c.collection_name AS joined,
                left(c.collection_name, 11) AS prefix, length(c.collection_name) AS length
             FROM atomicassets_schemas s JOIN atomicassets_collections c USING (contract, collection_name)
                JOIN atomicassets_assets a USING (contract) JOIN atomicassets_templates t USING (contract)
             WHERE s.contract = '${ASSETS}'`,
            [{ collections: 3, joined: true, prefix: short, length: 12 }]);

        stores('market, drop and pack rows',
            () => [
                contractLog(MARKET, 'lognewsale', { ...saleData, collection_name: LONG_COLLECTION }),
                dropLog({ collection_name: LONG_COLLECTION }),
            ],
            () => [
                tableRow(MARKET, 'royaltyconf', { collection: LONG_COLLECTION, founders: [], attribute_mode: 0, split_founders: 0, split_templates: 0, split_attributes: 0 }),
                tableRow(PACKS, 'packs', { pack_id: 1, collection_name: LONG_COLLECTION, unlock_time: 0, pack_template_id: -1, roll_counter: 0, display_data: '' }),
            ],
            `SELECT DISTINCT ${oneCharacter} FROM (
                SELECT collection_name FROM atomicmarket_sales WHERE market_contract = '${MARKET}'
                UNION ALL SELECT collection_name FROM atomicdropsx_drops WHERE contract = '${DROPS}'
                UNION ALL SELECT collection_name FROM atomicmarket_royalties_config WHERE market_contract = '${MARKET}'
                UNION ALL SELECT collection_name FROM atomicpacksx_packs WHERE contract = '${PACKS}') names`,
            [{ prefix: short, length: 12 }]);

        stores('simpleassets category', () => [createLog({ category: 'iv.categoriej' })], () => [],
            `SELECT left(category, 11) AS prefix, length(category) AS length FROM simpleassets_assets WHERE contract = '${SIMPLE}'`,
            [{ prefix: 'iv.categori', length: 12 }]);

        stores('pending author of a collection', () => [],
            () => [collectionRow(), tableRow(ASSETS, 'authorswaps', { collection_name: COLLECTION, current_author: USER, new_author: LONG_AUTHOR, acceptance_date: 10 })],
            'SELECT author, new_author_name, new_author_date FROM atomicassets_collections WHERE contract = \'' + ASSETS + '\'',
            [{ author: USER, new_author_name: STORED_LONG_AUTHOR, new_author_date: '10000' }]);

        stores('logged author swap with the acceptance date of its row',
            () => [userAction(ASSETS, 'createauswap', { collection_name: COLLECTION, new_author: LONG_AUTHOR, owner: true })],
            () => [collectionRow(), tableRow(ASSETS, 'authorswaps', { collection_name: COLLECTION, current_author: USER, new_author: LONG_AUTHOR, acceptance_date: 10 })],
            'SELECT metadata FROM contract_traces WHERE account = \'' + ASSETS + '\'',
            [{ metadata: { collection_name: COLLECTION, new_author: STORED_LONG_AUTHOR, owner: true, acceptance_date: 10 } }],
            ['head', 'fork']);

        stores('changed author of a simpleassets asset',
            () => [createLog(), userAction(SIMPLE, 'changeauthor', { author: USER, newauthor: LONG_AUTHOR, owner: USER, assetids: [100], memo: '' })], () => [],
            'SELECT asset_id, author, owner FROM simpleassets_assets WHERE contract = \'' + SIMPLE + '\'',
            [{ asset_id: '100', author: STORED_LONG_AUTHOR, owner: USER }]);
    });

    describe('long asset lists', () => {
        const ids = Array.from({ length: 13_108 }, (_, index) => index + 1);
        const lists: [string, string, () => Trace][] = [
            ['offer', `atomicassets_offers_assets WHERE contract = '${ASSETS}'`, (): Trace => contractLog(ASSETS, 'lognewoffer', {
                offer_id: 1, sender: USER, recipient: 'ivother', sender_asset_ids: ids, recipient_asset_ids: [], memo: '',
            })],
            ['buy offer', `atomicmarket_buyoffers_assets WHERE market_contract = '${MARKET}'`, (): Trace => buyofferLog('', ids)],
            ['auction', `atomicmarket_auctions_assets WHERE market_contract = '${MARKET}'`, (): Trace => contractLog(MARKET, 'lognewauct', {
                auction_id: 1, seller: USER, asset_ids: ids, starting_bid: '1.0000 TOK', duration: 1, end_time: 1,
                maker_marketplace: '', collection_name: COLLECTION, collection_fee: 0,
            })],
            ['gift link', `atomictools_links_assets WHERE tools_contract = '${TOOLS}'`, (): Trace => linkLog(ids)],
        ];

        for (const [label, table, trace] of lists) {
            const query = `SELECT COUNT(*)::int AS total, COUNT(DISTINCT asset_id)::int AS ids, MIN(asset_id) AS first, MAX(asset_id) AS last FROM ${table}`;

            stores('stores every asset of one ' + label, () => [trace()], () => [], query,
                [{ total: 13_108, ids: 13_108, first: '1', last: '13108' }]);

            it('removes every asset of one ' + label + ' when a fork drops it', async () => {
                const receiver = await start('head');

                await send(receiver, [trace()], []);
                await expectCheckpoint(receiver, BLOCK);
                await send(receiver, [], [], BLOCK, '1');

                await expectCheckpoint(receiver, BLOCK);
                expect((await raw.query(query)).rows).to.deep.equal([{ total: 0, ids: 0, first: null, last: null }]);
            });
        }
    });

    describe('duplicate ids', () => {
        stores('stores one row per asset of a gift link', () => [linkLog([5, 6, 5])], () => [],
            'SELECT asset_id FROM atomictools_links_assets WHERE tools_contract = \'' + TOOLS + '\' ORDER BY asset_id',
            [{ asset_id: '5' }, { asset_id: '6' }]);
    });

    describe('oracle pairs', () => {
        const pairs = `SELECT delphi_pair_name, base_symbol, median_precision, median FROM delphioracle_pairs WHERE contract = '${ORACLE}' ORDER BY delphi_pair_name`;
        const pairRow = (overrides: any = {}): Row => tableRow(ORACLE, 'pairs', { ...PAIR, ...overrides });
        const datapoint = (scope: string, median: string): Row => tableRow(ORACLE, 'datapoints', { id: 1, owner: USER, value: 1, median, timestamp: 0 }, scope);
        const good = { delphi_pair_name: 'ivpair', base_symbol: 'TOK', median_precision: 4, median: '1' };

        const badSymbol = (): Row => {
            const row = pairRow();
            const bytes = Buffer.from(row.value);
            const position = bytes.indexOf(Buffer.from('0455534400000000'.replace('04', '02'), 'hex'));
            bytes.set([2, 0, 97, 0, 0, 0, 0, 0], position);

            return { ...row, value: Uint8Array.from(bytes) };
        };

        const invalid: [string, () => Row][] = [
            ['a precision above the stored maximum', (): Row => pairRow({ name: 'ivbad', quoted_precision: '9223372036854775808' })],
            ['a symbol that cannot be decoded', badSymbol],
        ];

        for (const [label, row] of invalid) {
            it('skips a pair with ' + label + ' and stores the next one', async () => {
                const receiver = await start('head');

                await send(receiver, [], [row(), pairRow()]);

                await expectCheckpoint(receiver, BLOCK);
                expect((await raw.query(pairs)).rows).to.deep.equal([good]);
            });
        }

        it('stores a pair with a 13 character name and its median', async () => {
            const receiver = await start('head');

            await send(receiver, [], [pairRow({ name: 'iv.oraclepaij' }), datapoint('iv.oraclepaij', '77')]);

            await expectCheckpoint(receiver, BLOCK);
            const { rows } = await raw.query(pairs);
            expect(rows).to.have.length(1);
            expect(rows[0].delphi_pair_name).to.have.length(12);
            expect(rows[0].median).to.equal('77');
        });

        it('ignores a datapoint of a pair that is not on chain, and uses the pair once it appears', async () => {
            const receiver = await start('head');

            await send(receiver, [], [datapoint('ivpair', '5')]);
            await expectCheckpoint(receiver, BLOCK);
            expect((await raw.query(pairs)).rows).to.deep.equal([]);

            await send(receiver, [], [pairRow()], BLOCK + 1);
            await send(receiver, [], [datapoint('ivpair', '6')], BLOCK + 2);
            await expectCheckpoint(receiver, BLOCK + 2);
            expect((await raw.query(pairs)).rows).to.deep.equal([{ ...good, median: '6' }]);
        });

        it('stores the largest median that fits', async () => {
            const receiver = await start('head');

            await send(receiver, [], [pairRow(), datapoint('ivpair', '18446744073709551615')]);
            await expectCheckpoint(receiver, BLOCK);
            expect((await raw.query(pairs)).rows).to.deep.equal([{ ...good, median: '9223372036854775807' }]);
        });

        it('keeps the earlier median when the new one is zero', async () => {
            const receiver = await start('head');

            await send(receiver, [], [pairRow(), datapoint('ivpair', '0')]);

            await expectCheckpoint(receiver, BLOCK);
            expect((await raw.query(pairs)).rows).to.deep.equal([good]);
        });

        it('stores the pair and the median again after a fork', async () => {
            const receiver = await start('head');

            await send(receiver, [], [pairRow(), datapoint('ivpair', '8')]);
            await send(receiver, [], [], BLOCK, '1');
            expect((await raw.query(pairs)).rows).to.deep.equal([]);

            await send(receiver, [], [pairRow(), datapoint('ivpair', '9')], BLOCK + 1);
            await expectCheckpoint(receiver, BLOCK + 1);
            expect((await raw.query(pairs)).rows).to.deep.equal([{ ...good, median: '9' }]);
        });

        it('starts with the valid pairs when the chain also lists invalid ones', async () => {
            oraclePairs = [
                { ...PAIR, name: 'ivaaa' },
                { ...PAIR, name: 'ivbad', quoted_precision: '9223372036854775808' },
                { ...PAIR, name: 'ivbadsym', base_symbol: '4,' },
                { ...PAIR, name: 'iv.oraclepaij' },
                { ...PAIR, name: 'ivzzz' },
            ];

            await start('head');

            const { rows } = await raw.query(pairs);
            expect(rows.map(row => row.delphi_pair_name.slice(0, 11)).sort()).to.deep.equal(['iv.oraclepa', 'ivaaa', 'ivzzz']);
        });

        it('keeps the startup transaction usable when one insert fails', async () => {
            await raw.query('ALTER TABLE delphioracle_pairs ADD CONSTRAINT iv_reject CHECK (delphi_pair_name <> \'ivreject\')');

            try {
                oraclePairs = [{ ...PAIR, name: 'ivreject' }, { ...PAIR, name: 'ivzzz' }];

                await start('head');

                expect((await raw.query(pairs)).rows.map(row => row.delphi_pair_name)).to.deep.equal(['ivzzz']);
            } finally {
                await raw.query('ALTER TABLE delphioracle_pairs DROP CONSTRAINT iv_reject');
            }
        });
    });

    describe('oracle pairs of market symbol pairs', () => {
        const longPair = 'iv.oraclepaij';
        const symbolPair = (delphiPair: string, listingSymbol: string = '2,USD'): any => ({
            listing_symbol: listingSymbol, settlement_symbol: '4,TOK', delphi_pair_name: delphiPair, invert_delphi_pair: false,
        });
        const configRow = (...pairs: any[]): Row => tableRow(MARKET, 'config', {
            version: '1.3.1', sale_counter: 1, auction_counter: 1, minimum_bid_increase: 0.1, minimum_auction_duration: 1,
            maximum_auction_duration: 2, auction_reset_duration: 1, supported_symbol_pairs: pairs,
            supported_tokens: [{ token_contract: 'ivtoken', token_symbol: '4,TOK' }], maker_market_fee: 0.01, taker_market_fee: 0.01,
            atomicassets_account: ASSETS, delphioracle_account: ORACLE,
        });
        const purchase = (saleId: number): Trace => userAction(MARKET, 'purchasesale', {
            buyer: USER, sale_id: saleId, intended_delphi_median: 500, taker_marketplace: '',
        });
        const usdSale = (saleId: number): Trace => contractLog(MARKET, 'lognewsale', {
            ...saleData, sale_id: saleId, asset_ids: [saleId], listing_price: '10.00 USD',
        });
        const warned = (text: string): boolean => (logger.warn as sinon.SinonStub).getCalls().some(call => String(call.args[0]).includes(text));

        async function mappings(): Promise<any[]> {
            const { rows } = await raw.query(
                `SELECT listing_symbol, left(delphi_pair_name, 11) AS prefix, length(delphi_pair_name) AS length
                 FROM atomicmarket_symbol_pairs JOIN delphioracle_pairs USING (delphi_pair_name)
                 WHERE market_contract = $1 ORDER BY listing_symbol`,
                [MARKET]
            );

            return rows;
        }

        it('reads an oracle pair at startup that the first page of the pairs table does not have', async () => {
            const names = Array.from({ length: 100 }, (_, index) => 'ivp' + String.fromCharCode(97 + index % 26) + String.fromCharCode(97 + Math.floor(index / 26)));
            oraclePairs = [...names, 'ivpzz', longPair].map(name => ({ ...PAIR, name }));
            symbolPairs = [symbolPair('ivpzz'), symbolPair(longPair, '2,EUR')];

            await start('head');

            expect(await mappings()).to.deep.equal([
                { listing_symbol: 'EUR', prefix: 'iv.oraclepa', length: 12 },
                { listing_symbol: 'USD', prefix: 'ivpzz', length: 5 },
            ]);
        });

        it('starts without a symbol pair whose oracle pair is missing or has no row form', async () => {
            oraclePairs = [{ ...PAIR, name: 'ivbad', base_symbol: '4,' }, PAIR];
            symbolPairs = [symbolPair('ivgone', '2,EUR'), symbolPair('ivbad', '2,GBP'), symbolPair('ivpair')];

            await start('head');

            expect((await mappings()).map(row => row.listing_symbol)).to.deep.equal(['USD']);
            expect(warned('skipping symbol pair 2,EUR:4,TOK')).to.equal(true);
            expect(warned('skipping symbol pair 2,GBP:4,TOK')).to.equal(true);
        });

        it('does not start when the read of an oracle pair fails', async () => {
            symbolPairs = [symbolPair('ivpair')];
            const read = connection.chain.rpc.get_table_rows as sinon.SinonStub;
            read.withArgs(sinon.match({ code: ORACLE, lower_bound: 'ivpair' })).rejects(new Error('HTTP 503'));
            let error: any;

            try {
                await start('head');
            } catch (e) {
                error = e;
            }

            expect(error?.message).to.equal('HTTP 503');
            expect(await mappings()).to.deep.equal([]);
        });

        for (const mode of ['head', 'catchup'] as const) {
            it('changes to a 13 character pair, keeps the mapping for an invalid one and prices by block (' + mode + ')', async () => {
                oraclePairs = [PAIR];
                symbolPairs = [symbolPair('ivpair')];
                const receiver = await start(mode);
                oraclePairs = [PAIR, { ...PAIR, name: longPair, quoted_precision: '5' }, { ...PAIR, name: 'ivbad', quoted_precision: '9223372036854775808' }];

                if (mode === 'catchup') {
                    receiver.collectedBlocks = 20;
                }
                const step = async (offset: number, traces: Trace[], rows: Row[]): Promise<void> => send(receiver, traces, rows, BLOCK + offset);
                await step(0, [usdSale(1), usdSale(2), usdSale(3)], []);
                await step(1, [purchase(1)], [configRow(symbolPair(longPair))]);
                await step(2, [purchase(2)], [configRow(symbolPair('ivbad'))]);
                await step(3, [purchase(3)], []);
                await step(4, [], []);
                await expectCheckpoint(receiver, BLOCK + 4);

                const { rows } = await raw.query(
                    'SELECT sale_id, final_price FROM atomicmarket_sales WHERE market_contract = $1 ORDER BY sale_id', [MARKET]
                );
                // One more digit of oracle precision makes the price ten times higher.
                expect(rows).to.deep.equal([
                    { sale_id: '1', final_price: '2000000' },
                    { sale_id: '2', final_price: '20000000' },
                    { sale_id: '3', final_price: '20000000' },
                ]);
                expect(await mappings()).to.deep.equal([{ listing_symbol: 'USD', prefix: 'iv.oraclepa', length: 12 }]);
                expect(warned('uses the delphi pair ivbad')).to.equal(true);
            });
        }
    });

    describe('position of the reader', () => {
        it('is saved in the transaction that stores buffered rows', async () => {
            const receiver = await start('catchup');
            receiver.lastBlockUpdate = BLOCK - 1;

            await send(receiver, [contractLog(MARKET, 'lognewsale', saleData)], []);

            await expectCheckpoint(receiver, BLOCK);
            expect((await raw.query(sales)).rows).to.deep.equal([{ seller: USER }]);
        });
    });

    describe('fork rollback of json lists', () => {
        it('restores the earlier list when a fork removes the change', async () => {
            const receiver = await start('head');
            const config = (weight: number): Row => tableRow(MARKET, 'royaltyconf', {
                collection: COLLECTION, founders: [{ recipient: USER, weight }], attribute_mode: 0,
                split_founders: 0, split_templates: 0, split_attributes: 0,
            });

            await send(receiver, [], [config(1)]);
            await send(receiver, [], [config(2)], BLOCK + 1);
            await send(receiver, [], [], BLOCK + 1, '1');

            await expectCheckpoint(receiver, BLOCK + 1);
            const stored = await raw.query('SELECT founders FROM atomicmarket_royalties_config WHERE market_contract = $1', [MARKET]);
            expect(stored.rows).to.deep.equal([{ founders: [{ recipient: USER, weight: 1 }] }]);
        });
    });
});
