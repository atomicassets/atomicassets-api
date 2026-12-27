import { describe, expect, it } from 'vitest';
import sinon from 'sinon';
import {ApiError} from '../error';
import {HTTPServer} from '../server';
import {ActionHandler} from '../actionhandler';
import {AtomicAssetsNamespace} from './atomicassets';
import {AssetApi} from './atomicassets/routes/assets';
import {OfferApi} from './atomicassets/routes/offers';
import {getAssetLogsAction, getAssetStatsAction} from './atomicassets/handlers/assets';
import {getOfferLogsCountAction} from './atomicassets/handlers/offers';
import {getTemplateAction, getTemplateLogsAction, getTemplateStatsAction} from './atomicassets/handlers/templates';
import {getAssetSalesAction} from './atomicmarket/handlers/prices';
import {getSaleAction, getSaleLogsAction} from './atomicmarket/handlers/sales';
import {getAuctionAction, getAuctionLogsAction} from './atomicmarket/handlers/auctions';
import {getBuyOfferAction, getBuyOfferLogsAction} from './atomicmarket/handlers/buyoffers';
import {getTemplateBuyOfferAction, getTemplateBuyOfferLogsAction} from './atomicmarket/handlers/template-buyoffers';
import {getLinkAction, getLinkLogsAction} from './atomictools/handlers/links';

// Every route whose path parameter reaches a bigint SQL parameter.
function routes(db: unknown): Array<{path: string, param: string, handler: ActionHandler}> {
    const core = {args: {atomicassets_account: 'aatest'}} as AtomicAssetsNamespace;
    const server = db as HTTPServer;
    const assets = new AssetApi(core, server, 'Asset', 'atomicassets_assets_master', (x: unknown) => x);
    const offers = new OfferApi(
        core, server, 'Offer', 'atomicassets_offers_master', (x: unknown) => x,
        'atomicassets_assets_master', (x: unknown) => x
    );

    return [
        {path: 'atomicassets /v1/assets/:asset_id', param: 'asset_id', handler: assets.getAssetAction},
        {path: 'atomicassets /v1/assets/:asset_id/stats', param: 'asset_id', handler: getAssetStatsAction},
        {path: 'atomicassets /v1/assets/:asset_id/logs', param: 'asset_id', handler: getAssetLogsAction},
        {path: 'atomicassets /v1/offers/:offer_id', param: 'offer_id', handler: offers.getOfferAction},
        {path: 'atomicassets /v1/offers/:offer_id/logs', param: 'offer_id', handler: getOfferLogsCountAction},
        {path: 'atomicassets /v1/templates/:collection_name/:template_id', param: 'template_id', handler: getTemplateAction},
        {path: 'atomicassets /v1/templates/[:collection_name/]:template_id/stats', param: 'template_id', handler: getTemplateStatsAction},
        {path: 'atomicassets /v1/templates/:collection_name/:template_id/logs', param: 'template_id', handler: getTemplateLogsAction},
        {path: 'atomicmarket /v1/assets/:asset_id/sales', param: 'asset_id', handler: getAssetSalesAction},
        {path: 'atomicmarket /v1/sales/:sale_id', param: 'sale_id', handler: getSaleAction},
        {path: 'atomicmarket /v1/sales/:sale_id/logs', param: 'sale_id', handler: getSaleLogsAction},
        {path: 'atomicmarket /v1/auctions/:auction_id', param: 'auction_id', handler: getAuctionAction},
        {path: 'atomicmarket /v1/auctions/:auction_id/logs', param: 'auction_id', handler: getAuctionLogsAction},
        {path: 'atomicmarket /v1/buyoffers/:buyoffer_id', param: 'buyoffer_id', handler: getBuyOfferAction},
        {path: 'atomicmarket /v1/buyoffers/:buyoffer_id/logs', param: 'buyoffer_id', handler: getBuyOfferLogsAction},
        {path: 'atomicmarket /v1/template_buyoffers/:buyoffer_id', param: 'buyoffer_id', handler: getTemplateBuyOfferAction},
        {path: 'atomicmarket /v1/template_buyoffers/:buyoffer_id/logs', param: 'buyoffer_id', handler: getTemplateBuyOfferLogsAction},
        {path: 'atomictools /v1/links/:link_id', param: 'link_id', handler: getLinkAction},
        {path: 'atomictools /v1/links/:link_id/logs', param: 'link_id', handler: getLinkLogsAction},
    ];
}

function setup(): {db: {query: sinon.SinonStub}, ctx: (pathParams: Record<string, string>) => any} {
    const db = {query: sinon.stub().resolves({rows: [], rowCount: 0})};
    const coreArgs = {atomicassets_account: 'aatest', atomicmarket_account: 'amtest', atomictools_account: 'attest'};

    return {db, ctx: (pathParams) => ({db, coreArgs, pathParams: {collection_name: 'testcol', ...pathParams}})};
}

async function settle(promise: Promise<unknown>): Promise<{error?: ApiError}> {
    try {
        await promise;
        return {};
    } catch (error) {
        return {error};
    }
}

describe('path id parameters bound as bigint', () => {
    for (const {path, param} of routes(null)) {
        describe(path, () => {
            for (const value of [
                'favicon.ico', 'historypage.js', 'NewWindow_2_all.js', 'HEAD', 'null',
                '9223372036854775808', '99999999999999999999',
            ]) {
                it(`answers 400 for ${value} before any query runs`, async () => {
                    const {db, ctx} = setup();
                    const {handler} = routes(db).find(r => r.path === path);

                    const {error} = await settle(handler({}, ctx({[param]: value})));

                    expect(error).to.be.instanceof(ApiError);
                    expect(error.code).to.equal(400);
                    expect(error.message).to.equal(`Invalid value for parameter ${param}`);
                    expect(db.query.called).to.equal(false);
                });
            }

            for (const value of ['1', '9223372036854775807']) {
                it(`queries with the numeric id ${value} that has no row`, async () => {
                    const {db, ctx} = setup();
                    const {handler} = routes(db).find(r => r.path === path);

                    const {error} = await settle(handler({}, ctx({[param]: value})));

                    expect(error?.code).to.not.equal(400);
                    expect(db.query.called).to.equal(true);
                    if (value === '1') {
                        expect(JSON.stringify(db.query.firstCall.args[1])).to.contain(value);
                    }
                });
            }

            it('binds an id with leading zeros as its canonical decimal form', async () => {
                const {db, ctx} = setup();
                const {handler} = routes(db).find(r => r.path === path);

                const {error} = await settle(handler({}, ctx({[param]: '007'})));

                expect(error?.code).to.not.equal(400);
                expect(db.query.called).to.equal(true);
                const values: unknown[] = db.query.firstCall.args[1];
                expect(values).to.not.include('007');
                for (const value of values.filter((v): v is string => typeof v === 'string' && v.startsWith('{'))) {
                    expect(() => JSON.parse(value), value).to.not.throw();
                    expect(JSON.stringify(JSON.parse(value))).to.match(/:"?7"?[,}]/);
                }
            });
        });
    }
});
