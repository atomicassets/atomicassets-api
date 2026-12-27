import { beforeAll, describe, expect, it } from 'vitest';
import sinon from 'sinon';
import {ApiError} from '../error';
import {ActionHandler} from '../actionhandler';
import {initListValidator} from './lists';
import {getAccountsAction} from './atomicassets/handlers/accounts';
import {getAssetsCountAction, getRawAssetsAction} from './atomicassets/handlers/assets';
import {getBurnsAction} from './atomicassets/handlers/burns';
import {getRawOffersAction} from './atomicassets/handlers/offers';
import {getTemplatesAction} from './atomicassets/handlers/templates';
import {getRawTransfersAction} from './atomicassets/handlers/transfers';
import {getAuctionsAction} from './atomicmarket/handlers/auctions';
import {getBuyOffersAction} from './atomicmarket/handlers/buyoffers';
import {
    getPricesAction, getPricesAssetsAction, getPricesSalesDaysAction, getPricesTemplatesAction, getUsersInventoryPrices
} from './atomicmarket/handlers/prices';
import {getRoyaltyPayoutsAction, getRoyaltyTemplateRulesAction} from './atomicmarket/handlers/royalties';
import {getSalesAction} from './atomicmarket/handlers/sales';
import {getSalesV2Action} from './atomicmarket/handlers/sales2';
import {getTemplateStatsAction} from './atomicmarket/handlers/stats';
import {getTemplateBuyOffersAction} from './atomicmarket/handlers/template-buyoffers';
import {getLinksAction} from './atomictools/handlers/links';

// Every list action whose `ids` filter and primary id filter reach a bigint
// SQL parameter. `lookup` is a query the action runs before its filters
// with the rows it answers.
type Action = {name: string, key: string, handler: ActionHandler, params?: Record<string, string>, lookup?: unknown[]};
const actions: Action[] = [
    {name: 'atomicassets /v1/assets', key: 'asset_id', handler: getRawAssetsAction},
    {name: 'atomicassets /v1/offers', key: 'offer_id', handler: getRawOffersAction},
    {name: 'atomicassets /v1/templates', key: 'template_id', handler: getTemplatesAction},
    {name: 'atomicassets /v1/transfers', key: 'transfer_id', handler: getRawTransfersAction},
    {name: 'atomicmarket /v1/auctions', key: 'auction_id', handler: getAuctionsAction},
    {name: 'atomicmarket /v1/buyoffers', key: 'buyoffer_id', handler: getBuyOffersAction},
    {name: 'atomicmarket /v1/prices/assets', key: 'asset_id', handler: getPricesAssetsAction},
    {name: 'atomicmarket /v1/prices/inventory/:account', key: 'asset_id', handler: getUsersInventoryPrices},
    {name: 'atomicmarket /v1/royalty_payouts', key: 'log_global_sequence', handler: getRoyaltyPayoutsAction},
    {name: 'atomicmarket /v1/sales', key: 'sale_id', handler: getSalesAction},
    {name: 'atomicmarket /v2/sales', key: 'sale_id', handler: getSalesV2Action},
    {
        name: 'atomicmarket /v1/stats/templates', key: 'template_id', handler: getTemplateStatsAction,
        params: {symbol: 'WAX'}, lookup: [{token_symbol: 'WAX', token_contract: 'eosio.token', token_precision: 8}],
    },
    {name: 'atomicmarket /v1/template_buyoffers', key: 'buyoffer_id', handler: getTemplateBuyOffersAction},
    {name: 'atomictools /v1/links', key: 'link_id', handler: getLinksAction},
];

type StubDb = {query: sinon.SinonStub, fetchOne: sinon.SinonStub, fetchAll: sinon.SinonStub};

function setup(lookup?: unknown[]): {db: StubDb, ctx: any} {
    const db = {
        query: sinon.stub().resolves({rows: [], rowCount: 0}),
        fetchOne: sinon.stub().resolves(undefined),
        fetchAll: sinon.stub().resolves([]),
    };
    if (lookup) {
        db.query.onFirstCall().resolves({rows: lookup, rowCount: lookup.length});
    }
    const coreArgs = {atomicassets_account: 'aatest', atomicmarket_account: 'amtest', atomictools_account: 'attest'};

    return {db, ctx: {db, coreArgs, pathParams: {account: 'testacc'}}};
}

// The number of queries the action ran, its lookup excluded.
function queries(db: StubDb, lookup?: unknown[]): number {
    return db.query.callCount - (lookup && db.query.called ? 1 : 0) + db.fetchOne.callCount + db.fetchAll.callCount;
}

async function settle(promise: Promise<unknown>): Promise<{error?: ApiError}> {
    try {
        await promise;
        return {};
    } catch (error) {
        return {error};
    }
}

describe('list filters bound to integer columns', () => {
    beforeAll(() => {
        initListValidator({query: async () => ({rows: [], rowCount: 0})} as any);
    });

    it('answers 400 for the logged templates request before any query runs', async () => {
        const {db, ctx} = setup();

        const {error} = await settle(getTemplatesAction(
            {collection_name: 'zabbix', template_id: 'favicon.ico', limit: '1'}, ctx
        ));

        expect(error).to.be.instanceof(ApiError);
        expect(error.code).to.equal(400);
        expect(error.message).to.equal('Invalid value for parameter template_id');
        expect(queries(db)).to.equal(0);
    });

    // The state filters reach a smallint SQL parameter (an integer one for links).
    for (const {name, handler} of [
        {name: 'atomicassets /v1/offers', handler: getRawOffersAction},
        {name: 'atomicmarket /v2/sales', handler: getSalesV2Action},
        {name: 'atomictools /v1/links', handler: getLinksAction},
    ]) {
        describe(`${name} state`, () => {
            for (const value of ['HEAD', '1,favicon.ico', '1.5', '99999']) {
                it(`answers 400 for state=${value} before any query runs`, async () => {
                    const {db, ctx} = setup();

                    const {error} = await settle(handler({state: value}, ctx));

                    expect(error).to.be.instanceof(ApiError);
                    expect(error.code).to.equal(400);
                    expect(error.message).to.equal('Invalid value for parameter state');
                    expect(queries(db)).to.equal(0);
                });
            }

            for (const value of ['', '0,1']) {
                it(`queries with state=${value}`, async () => {
                    const {db, ctx} = setup();

                    const {error} = await settle(handler({state: value}, ctx));

                    expect(error?.code).to.not.equal(400);
                    expect(queries(db)).to.be.greaterThan(0);
                    const bound = db.query.args.map(args => JSON.stringify(args[1]));
                    expect(bound.some(values => values.includes('[0,1]') || values.includes('["0","1"]'))).to.equal(value !== '');
                });
            }
        });
    }

    for (const {name, key, handler, params, lookup} of actions) {
        describe(name, () => {
            // Fills the process caches of the action, such as the contract
            // config that auctions read, so the counts below see one request.
            beforeAll(async () => {
                const {ctx} = setup(lookup);
                await settle(handler({...params}, ctx));
            });

            for (const param of ['ids', key]) {
                for (const value of ['favicon.ico', 'HEAD', '1,null', '9223372036854775808']) {
                    it(`answers 400 for ${param}=${value} before any query runs`, async () => {
                        const {db, ctx} = setup(lookup);

                        const {error} = await settle(handler({...params, [param]: value}, ctx));

                        expect(error).to.be.instanceof(ApiError);
                        expect(error.code).to.equal(400);
                        expect(error.message).to.equal(`Invalid value for parameter ${param}`);
                        expect(queries(db, lookup)).to.equal(0);
                    });
                }

                it(`queries with the id list ${param}=1,007`, async () => {
                    const {db, ctx} = setup(lookup);

                    const {error} = await settle(handler({...params, [param]: '1,007'}, ctx));

                    expect(error?.code).to.not.equal(400);
                    expect(queries(db, lookup)).to.be.greaterThan(0);
                    const bound = db.query.args.map(args => JSON.stringify(args[1]));
                    expect(bound.some(values => values.includes('["1","7"]')), bound.join('\n')).to.equal(true);
                });
            }
        });
    }
});

// Each SQL text and bound value list the action sent, its lookup included.
function sent(db: StubDb): {sql: string, bound: string} {
    const calls = [...db.query.args, ...db.fetchOne.args, ...db.fetchAll.args];

    return {
        sql: calls.map(args => String(args[0])).join('\n'),
        bound: calls.map(args => JSON.stringify(args[1] ?? [])).join('\n'),
    };
}

describe('id filters with null or out-of-range values', () => {
    beforeAll(() => {
        initListValidator({query: async () => ({rows: [], rowCount: 0})} as any);
    });

    type Case = {name: string, param: string, handler: ActionHandler, params?: Record<string, string>, lookup?: unknown[], coreArgs?: Record<string, unknown>};

    function run(c: Case, value: string): Promise<{error?: ApiError, db: StubDb}> {
        const {db, ctx} = setup(c.lookup);
        ctx.pathParams.collection_name = 'testcol';
        Object.assign(ctx.coreArgs, c.coreArgs);

        return settle(c.handler({...c.params, [c.param]: value}, ctx)).then(({error}) => ({error, db}));
    }

    function expectInvalid(c: Case, value: string): void {
        it(`answers 400 for ${c.param}=${value} before any query runs`, async () => {
            const {error, db} = await run(c, value);

            expect(error).to.be.instanceof(ApiError);
            expect(error.code).to.equal(400);
            expect(error.message).to.equal(`Invalid value for parameter ${c.param}`);
            expect(queries(db, c.lookup)).to.equal(0);
        });
    }

    function expectQuery(c: Case, value: string, check: (sent: {sql: string, bound: string}) => void): void {
        it(`queries with ${c.param}=${value} and binds no null string`, async () => {
            const {error, db} = await run(c, value);

            expect(error?.code).to.not.equal(400);
            expect(queries(db, c.lookup)).to.be.greaterThan(0);
            const result = sent(db);
            expect(result.bound).to.not.include('"null"');
            check(result);
        });
    }

    const outOfRange = ['9223372036854775808', '1,9223372036854775808', '-9223372036854775809'];
    const longList = Array.from({length: 12}, (_, i) => String(i + 1)).join(',');

    // Filters on a column that holds no null.
    const notNullable: Case[] = [
        {name: 'atomicassets /v1/transfers', param: 'asset_id', handler: getRawTransfersAction},
        {name: 'atomicassets /v1/offers', param: 'asset_id', handler: getRawOffersAction},
        {name: 'atomicassets /v1/burns', param: 'asset_id', handler: getBurnsAction},
        {name: 'atomicassets /v1/accounts', param: 'asset_id', handler: getAccountsAction},
        {name: 'atomicmarket /v1/sales', param: 'asset_id', handler: getSalesAction},
        {name: 'atomicmarket /v1/buyoffers', param: 'asset_id', handler: getBuyOffersAction},
        {name: 'atomicmarket /v2/sales', param: 'asset_id', handler: getSalesV2Action},
        {name: 'atomicmarket /v1/prices', param: 'asset_id', handler: getPricesAction},
        {name: 'atomicmarket /v1/prices/sales/days', param: 'asset_id', handler: getPricesSalesDaysAction},
        {name: 'atomicmarket /v1/prices/templates', param: 'template_id', handler: getPricesTemplatesAction},
        {name: 'atomicmarket /v1/template_buyoffers', param: 'template_id', handler: getTemplateBuyOffersAction},
        {name: 'atomicmarket /v1/royalties/:collection_name/templates', param: 'template_id', handler: getRoyaltyTemplateRulesAction},
    ];

    for (const c of notNullable) {
        describe(`${c.name} ${c.param} (not nullable)`, () => {
            for (const value of [...outOfRange, 'null', 'NULL', '1,null']) {
                expectInvalid(c, value);
            }
            expectQuery(c, '1,007', ({bound}) => expect(bound).to.include('["1","7"]'));
        });
    }

    // Equality filters on a column that can hold null.
    const nullable: (Case & {column: string})[] = [
        {name: 'atomicassets /v1/assets', param: 'template_id', handler: getRawAssetsAction, column: '"asset".template_id'},
        {name: 'atomicassets /v1/assets', param: 'template_whitelist', handler: getRawAssetsAction, column: '"asset".template_id'},
        {name: 'atomicassets /v1/transfers', param: 'template_id', handler: getRawTransfersAction, column: '"asset".template_id'},
        {name: 'atomicmarket /v1/sales', param: 'template_id', handler: getSalesAction, column: '"asset".template_id'},
        {name: 'atomicmarket /v1/prices', param: 'template_id', handler: getPricesAction, column: 'price.template_id'},
        {name: 'atomicmarket /v1/prices/sales/days', param: 'template_id', handler: getPricesSalesDaysAction, column: 'price.template_id'},
        {name: 'atomicmarket /v1/royalty_payouts', param: 'asset_id', handler: getRoyaltyPayoutsAction, column: 'payout.asset_id'},
    ];

    for (const c of nullable) {
        describe(`${c.name} ${c.param} (nullable)`, () => {
            for (const value of outOfRange) {
                expectInvalid(c, value);
            }
            expectQuery(c, 'null', ({sql}) => expect(sql).to.include(`${c.column} IS NULL`));
            expectQuery(c, '1,null', ({sql, bound}) => {
                expect(sql).to.include(`OR ${c.column} IS NULL)`);
                expect(bound).to.include('"1"');
            });
            expectQuery(c, '1,2,null', ({sql, bound}) => {
                expect(sql).to.include(`OR ${c.column} IS NULL)`);
                expect(bound).to.include('["1","2"]');
            });
            expectQuery(c, `${longList},null`, ({sql}) => {
                expect(sql).to.include(`WHERE u.c = ${c.column}) OR ${c.column} IS NULL)`);
            });
            expectQuery(c, '1,007', ({sql, bound}) => {
                expect(sql).to.not.include(`${c.column} IS NULL`);
                expect(bound).to.include('["1","7"]');
            });
            expectQuery(c, 'null,null', ({sql}) => {
                expect(sql).to.include(`${c.column} IS NULL`);
                expect(sql).to.not.include(`OR ${c.column} IS NULL)`);
            });
        });
    }

    describe('atomicmarket /v1/royalty_payouts listing_id (nullable, one value)', () => {
        const c: Case = {name: 'atomicmarket /v1/royalty_payouts', param: 'listing_id', handler: getRoyaltyPayoutsAction};
        for (const value of [...outOfRange, '1,null']) {
            expectInvalid(c, value);
        }
        expectQuery(c, 'null', ({sql}) => expect(sql).to.include('payout.listing_id IS NULL'));
        expectQuery(c, '7', ({sql, bound}) => {
            expect(sql).to.include('payout.listing_id = $');
            expect(bound).to.include('"7"');
        });
    });

    // The v2 sales template filter matches the template tokens and the
    // no-template flag of the precomputed filter array.
    describe('atomicmarket /v2/sales template_id (filter tokens)', () => {
        const c: Case = {name: 'atomicmarket /v2/sales', param: 'template_id', handler: getSalesV2Action};
        for (const value of outOfRange) {
            expectInvalid(c, value);
        }
        expectQuery(c, 'null', ({bound}) => expect(bound).to.include('"nt"'));
        expectQuery(c, 'null,null', ({sql, bound}) => {
            expect(bound).to.include('"nt"');
            expect(sql).to.not.include('template_ids :=');
        });
        // The template lookup binds the ids, and the main query matches the
        // tokens of the found templates or the no-template flag.
        for (const [value, ids] of [['1,null', '["aatest","1"]'], ['null,1', '["aatest","1"]'], ['7,null,007,1', '["aatest",["7","1"]]']]) {
            expectQuery(c, value, ({sql, bound}) => {
                expect(sql).to.match(/listing\.filter && create_atomicmarket_sales_filter\(template_ids := \$\d+, flags := \$\d+\)/);
                expect(bound).to.include('["nt"]');
                expect(bound).to.include(ids);
            });
        }
        // With a search the no-template part matches the asset names.
        expectQuery({...c, params: {search: 'abc'}}, '1,null', ({sql}) => {
            expect(sql).to.match(/listing\.filter && create_atomicmarket_sales_filter\(template_ids := \$\d+\) OR \(listing\.filter @> create_atomicmarket_sales_filter\(flags := \$\d+\) AND listing\.asset_names %> \$\d+\)/);
        });
    });

    // A blacklist with null also drops the rows with no template.
    const blacklists: (Case & {column: string})[] = [
        {name: 'atomicassets /v1/assets', param: 'template_blacklist', handler: getRawAssetsAction, column: '"asset".template_id'},
        {name: 'atomicmarket /v1/sales', param: 'template_blacklist', handler: getSalesAction, column: '"asset"."template_id"'},
        {name: 'atomicmarket /v1/auctions', param: 'template_blacklist', handler: getAuctionsAction, column: '"asset"."template_id"'},
    ];

    for (const c of blacklists) {
        describe(`${c.name} ${c.param} (blacklist)`, () => {
            beforeAll(async () => {
                const {ctx} = setup();
                await settle(c.handler({}, ctx));
            });

            for (const value of outOfRange) {
                expectInvalid(c, value);
            }
            expectQuery(c, 'null', ({sql}) => expect(sql).to.include(`${c.column} IS NOT NULL`));
            expectQuery(c, '1,null', ({sql, bound}) => {
                expect(sql).to.include(`${c.column} != $`);
                expect(sql).to.not.include(`${c.column} IS NULL`);
                expect(bound).to.include('"1"');
            });
            // The NOT EXISTS form of a long list keeps a null column by itself.
            expectQuery(c, `${longList},null`, ({sql}) => {
                expect(sql).to.include('NOT EXISTS (SELECT FROM UNNEST(');
                expect(sql).to.include(`${c.column} IS NOT NULL`);
            });
            expectQuery(c, '1,007', ({bound}) => expect(bound).to.include('["1","7"]'));
        });
    }

    describe('atomicmarket /v2/sales template_blacklist (filter tokens)', () => {
        const c: Case = {name: 'atomicmarket /v2/sales', param: 'template_blacklist', handler: getSalesV2Action};
        for (const value of outOfRange) {
            expectInvalid(c, value);
        }
        expectQuery(c, '1,null', ({bound}) => expect(bound).to.include('["t1","fnt"]'));
        expectQuery(c, '1,7', ({bound}) => expect(bound).to.include('["t1","t7"]'));
        expectQuery(c, '007', ({bound}) => expect(bound).to.include('["t7"]'));
    });

    // The aggregate count table stores no null template, so a null in a
    // list falls back to the asset scan.
    describe('atomicassets /v1/assets/_count with fast counts', () => {
        const coreArgs = {enable_fast_asset_counts: true};
        for (const param of ['template_id', 'template_whitelist', 'template_blacklist']) {
            const c: Case = {name: 'atomicassets /v1/assets/_count', param, handler: getAssetsCountAction, coreArgs};
            for (const value of outOfRange) {
                expectInvalid(c, value);
            }
            expectQuery(c, '1,null', ({sql}) => expect(sql).to.not.include('atomicassets_asset_counts'));
        }
        expectQuery(
            {name: 'atomicassets /v1/assets/_count', param: 'template_id', handler: getAssetsCountAction, coreArgs},
            'null', ({sql}) => expect(sql).to.include('ac.template_id = $')
        );
        // The aggregate stores a null template as zero, so a zero id in any
        // spelling falls back to the asset scan.
        for (const value of ['0', '00', '-0', '1,000']) {
            expectQuery(
                {name: 'atomicassets /v1/assets/_count', param: 'template_id', handler: getAssetsCountAction, coreArgs},
                value, ({sql}) => expect(sql).to.not.include('atomicassets_asset_counts')
            );
        }
        expectQuery(
            {name: 'atomicassets /v1/assets/_count', param: 'template_id', handler: getAssetsCountAction, coreArgs},
            '1,007', ({sql, bound}) => {
                expect(sql).to.include('atomicassets_asset_counts');
                expect(bound).to.include('["1","7"]');
            }
        );
    });
});
