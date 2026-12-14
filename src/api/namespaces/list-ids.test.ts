import 'mocha';
import {expect} from 'chai';
import sinon from 'sinon';
import {ApiError} from '../error';
import {ActionHandler} from '../actionhandler';
import {initListValidator} from './lists';
import {getRawAssetsAction} from './atomicassets/handlers/assets';
import {getRawOffersAction} from './atomicassets/handlers/offers';
import {getTemplatesAction} from './atomicassets/handlers/templates';
import {getRawTransfersAction} from './atomicassets/handlers/transfers';
import {getAuctionsAction} from './atomicmarket/handlers/auctions';
import {getBuyOffersAction} from './atomicmarket/handlers/buyoffers';
import {getPricesAssetsAction, getUsersInventoryPrices} from './atomicmarket/handlers/prices';
import {getRoyaltyPayoutsAction} from './atomicmarket/handlers/royalties';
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
    before(() => {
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
            before(async () => {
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
