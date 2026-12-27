import { afterAll, describe, expect } from 'vitest';
import { RequestValues } from '../../utils';
import { initAtomicMarketTest } from '../test';
import { getTestContext } from '../../../../utils/test';
import { getSalesCountV2Action, getSalesV2Action } from './sales2';
import {createMintAsset, defineEffectiveMintSuite, MintAssetSpec} from '../effective-mint-suite';
import { SaleApiState } from '../index';
import { OfferState } from '../../../../filler/handlers/atomicassets';
import { SaleState } from '../../../../filler/handlers/atomicmarket';
import { ApiError } from '../../../error';

const { client, txit } = initAtomicMarketTest();

async function getSalesIds(values: RequestValues, options = { refresh: true }): Promise<Array<number>> {
    const testContext = getTestContext(client);

    if (options.refresh) {
        await client.refreshSalesFilters();
    }

    const result = await getSalesV2Action(values, testContext);

    return result?.map((s: any) => s.sale_id);
}

describe('AtomicMarket Sales API', () => {
    describe('getSalesAction V2', () => {
        txit('works without filters', async () => {
            const { sale_id } = await client.createFullSale();

            expect(await getSalesIds({})).to.deep.equal([sale_id]);
        });

        txit('filters by waiting state', async () => {
            await client.createFullSale();
            const { sale_id } = await client.createFullSale({
                state: SaleState.WAITING,
            });

            expect(await getSalesIds({ state: `${SaleApiState.WAITING}` }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by listed state', async () => {
            await client.createFullSale({
                state: SaleState.WAITING,
            });

            await client.createFullSale({
                state: SaleState.LISTED,
            }, {}, {
                state: OfferState.ACCEPTED
            }, {});

            const { sale_id } = await client.createFullSale({
                state: SaleState.LISTED,
            });

            expect(await getSalesIds({ state: `${SaleApiState.LISTED}` }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by listed state (excluding sales that were unlisted)', async () => {
            const { sale_id: sale_id2 } = await client.createFullSale({
                state: SaleState.LISTED,
            });

            const { sale_id } = await client.createFullSale({
                state: SaleState.LISTED,
            });

            await client.refreshSalesFilters();

            await client.query(`UPDATE atomicmarket_sales SET state = ${SaleState.SOLD} WHERE sale_id = $1`, [sale_id2]);

            expect(await getSalesIds({ state: `${SaleApiState.LISTED}` }, { refresh: false }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by sold state', async () => {
            await client.createSale();
            const { sale_id } = await client.createFullSale({
                state: SaleState.SOLD,
            });

            expect(await getSalesIds({ state: `${SaleApiState.SOLD}` }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by invalid state', async () => {
            await client.createFullSale({
                state: SaleState.WAITING
            });

            await client.createSale({
                state: SaleState.LISTED,
            });

            const { sale_id } = await client.createFullSale({
                state: SaleState.LISTED,
            }, {}, {
                state: OfferState.ACCEPTED,
            });

            expect(await getSalesIds({ state: `${SaleApiState.INVALID}` }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by multiple states', async () => {
            await client.createFullSale();

            const { sale_id: sale_id1 } = await client.createFullSale({
                state: SaleState.WAITING,
            });

            const { sale_id: sale_id2 } = await client.createFullSale({
                state: SaleState.SOLD,
            });

            expect(await getSalesIds({ state: `${SaleApiState.WAITING},${SaleApiState.SOLD}` }))
                .to.deep.equal([sale_id2, sale_id1]);
        });

        txit('filters by minimum asset count', async () => {
            await client.createFullSale();

            const { sale_id, offer_id } = await client.createFullSale({});
            await client.createOfferAsset({ offer_id });

            expect(await getSalesIds({ min_assets: '2' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by maximum asset count', async () => {

            const { offer_id } = await client.createFullSale({});
            await client.createOfferAsset({ offer_id });

            const { sale_id } = await client.createFullSale();

            expect(await getSalesIds({ max_assets: '1' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by settlement symbol', async () => {

            await client.createToken({ token_symbol: '1TOKEN' });

            await client.createFullSale({
                settlement_symbol: '1TOKEN',
            });

            const { sale_id } = await client.createFullSale();

            expect(await getSalesIds({ symbol: 'TEST' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by multiple settlement symbols (comma-separated)', async () => {
            await client.createToken({ token_symbol: 'XUSDC' });
            await client.createToken({ token_symbol: 'OTHER' });

            const { sale_id: sale_id1 } = await client.createFullSale();
            const { sale_id: sale_id2 } = await client.createFullSale({
                settlement_symbol: 'XUSDC',
            });
            await client.createFullSale({
                settlement_symbol: 'OTHER',
            });

            expect(await getSalesIds({ symbol: 'TEST,XUSDC' }))
                .to.deep.equal([sale_id2, sale_id1]);
        });

        txit('throws error when price filter is used with multiple symbols', async () => {
            await client.createToken({ token_symbol: 'XUSDC' });

            let err;
            try {
                await getSalesIds({ symbol: 'TEST,XUSDC', min_price: '1' });
            } catch (e) {
                err = e;
            }

            expect(err as any).to.be.instanceof(ApiError);
            expect((err as any).message).to.equal('Price range filters require a single symbol, got multiple');
        });

        txit('throws error when minimum price filter is set without settlement symbol', async () => {

            let err;
            try {
                await getSalesIds({ min_price: '1' });
            } catch (e) {
                err = e;
            }

            expect(err as any).to.be.instanceof(ApiError);
            expect((err as any).message).to.equal('Price range filters require the "symbol" filter');
        });

        txit('throws error when maximum price filter is set without settlement symbol', async () => {

            let err;
            try {
                await getSalesIds({ max_price: '1' });
            } catch (e) {
                err = e;
            }

            expect(err as any).to.be.instanceof(ApiError);
            expect((err as any).message).to.equal('Price range filters require the "symbol" filter');
        });

        txit('filters by minimum price', async () => {
            await client.createFullSale({});

            const { sale_id } = await client.createFullSale({
                listing_price: 200000000,
            });

            expect(await getSalesIds({ symbol: 'TEST', min_price: '2' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by maximum price', async () => {
            await client.createFullSale({
                listing_price: 200000000,
            });

            const { sale_id } = await client.createFullSale({});

            expect(await getSalesIds({ symbol: 'TEST', max_price: '1' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters out seller contracts unless whitelisted', async () => {
            await client.createContractCode({
                account: 'excluded',
            });
            await client.createFullSale({
                seller: 'excluded',
            });

            await client.createContractCode({
                account: 'whitelisted',
            });
            const { sale_id } = await client.createFullSale({
                seller: 'whitelisted',
            });

            expect(await getSalesIds({ show_seller_contracts: 'false', contract_whitelist: 'whitelisted,abc' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by blacklisted sellers', async () => {
            await client.createFullSale({
                seller: 'blacklisted',
            });

            const { sale_id } = await client.createFullSale();

            expect(await getSalesIds({ seller_blacklist: 'blacklisted,abc' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by blacklisted buyers', async () => {
            await client.createFullSale({
                buyer: 'blacklisted',
            });

            const { sale_id } = await client.createFullSale();

            expect(await getSalesIds({ buyer_blacklist: 'blacklisted,abc' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by accounts', async () => {
            await client.createFullSale();

            const { sale_id: sale_id1 } = await client.createFullSale({ buyer: 'x' });
            const { sale_id: sale_id2 } = await client.createFullSale({ seller: 'x' });

            expect(await getSalesIds({ account: 'x,abc' }))
                .to.deep.equal([sale_id2, sale_id1]);
        });

        txit('filters by single seller', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({ seller: 'x' });

            expect(await getSalesIds({ seller: 'x' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by sellers', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({ seller: 'x' });

            expect(await getSalesIds({ seller: 'x,abc' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by single buyer', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({ buyer: 'x' });

            expect(await getSalesIds({ buyer: 'x' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by buyers', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({ buyer: 'x' });

            expect(await getSalesIds({ buyer: 'x,abc' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by maker marketplace', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({ maker_marketplace: 'x' });

            expect(await getSalesIds({ maker_marketplace: 'x,abc' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by taker marketplace', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({ taker_marketplace: 'x' });

            expect(await getSalesIds({ taker_marketplace: 'x,abc' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by maker or taker marketplace', async () => {
            await client.createFullSale();

            const { sale_id: sale_id1 } = await client.createFullSale({ maker_marketplace: 'x' });
            const { sale_id: sale_id2 } = await client.createFullSale({ taker_marketplace: 'x' });

            expect(await getSalesIds({ marketplace: 'x,abc' }))
                .to.deep.equal([sale_id2, sale_id1]);
        });

        txit('filters by single collection', async () => {
            await client.createFullSale();

            const { sale_id, collection_name } = await client.createFullSale();

            expect(await getSalesIds({ collection_name }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by collections', async () => {
            await client.createFullSale();

            const { sale_id, collection_name } = await client.createFullSale();

            expect(await getSalesIds({ collection_name: `${collection_name},abc` }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by minimum and maximum template mint', async () => {
            await client.createFullSale();
            await client.createFullSale({}, { template_mint: 1 });
            await client.createFullSale({}, { template_mint: 10 });

            const { sale_id } = await client.createFullSale({}, { template_mint: 5 });

            expect(await getSalesIds({ min_template_mint: '4', max_template_mint: '6' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by minimum template mint (excludes empty mints)', async () => {
            await client.createFullSale();
            await client.createFullSale({});

            const { sale_id } = await client.createFullSale({}, { template_mint: 1 });

            expect(await getSalesIds({ min_template_mint: '1' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by asset_id', async () => {
            await client.createFullSale();

            const { sale_id, asset_id } = await client.createFullSale();

            expect(await getSalesIds({ asset_id }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by asset owners', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({}, { owner: 'x' });

            expect(await getSalesIds({ owner: 'x,abc' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by single asset owner', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({}, { owner: 'x' });

            expect(await getSalesIds({ owner: 'x' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by asset burned', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({}, { owner: null });

            expect(await getSalesIds({ burned: 'true' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by asset not burned', async () => {
            await client.createFullSale({}, { owner: null });

            const { sale_id } = await client.createFullSale();

            expect(await getSalesIds({ burned: 'false' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by asset templates', async () => {
            await client.createFullSale({}, {
                template_id: (await client.createTemplate()).template_id,
            });

            const { template_id } = await client.createTemplate();
            const { sale_id } = await client.createFullSale({}, { template_id });

            expect(await getSalesIds({ template_id: `${template_id},-1` }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by single asset template', async () => {
            await client.createFullSale({}, {
                template_id: (await client.createTemplate()).template_id,
            });

            const { template_id } = await client.createTemplate();
            const { sale_id } = await client.createFullSale({}, { template_id });

            expect(await getSalesIds({ template_id: `${template_id}` }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by not having an asset template', async () => {
            await client.createFullSale({}, {
                template_id: (await client.createTemplate()).template_id,
            });

            const { sale_id } = await client.createFullSale();

            expect(await getSalesIds({ template_id: 'null' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by single schema', async () => {
            await client.createFullSale();

            const { schema_name } = await client.createSchema();
            const { sale_id } = await client.createFullSale({}, { schema_name });

            expect(await getSalesIds({ schema_name }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by schemas', async () => {
            await client.createFullSale();

            const { schema_name } = await client.createSchema();
            const { sale_id } = await client.createFullSale({}, { schema_name });

            expect(await getSalesIds({ schema_name: `${schema_name},z` }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by asset being transferable', async () => {
            await client.createFullSale({}, {
                template_id: (await client.createTemplate({ transferable: false })).template_id,
            });

            const { template_id } = await client.createTemplate({ transferable: true });
            const { sale_id } = await client.createFullSale({}, { template_id });

            expect(await getSalesIds({ is_transferable: 'true' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by asset not being transferable', async () => {
            await client.createFullSale({}, {
                template_id: (await client.createTemplate({ transferable: true })).template_id,
            });

            const { template_id } = await client.createTemplate({ transferable: false });
            const { sale_id } = await client.createFullSale({}, { template_id });

            expect(await getSalesIds({ is_transferable: 'false' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by asset being burnable', async () => {
            await client.createFullSale({}, {
                template_id: (await client.createTemplate({ burnable: false })).template_id,
            });

            const { template_id } = await client.createTemplate({ burnable: true });
            const { sale_id } = await client.createFullSale({}, { template_id });

            expect(await getSalesIds({ is_burnable: 'true' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by asset not being burnable', async () => {
            await client.createFullSale({}, {
                template_id: (await client.createTemplate({ burnable: true })).template_id,
            });

            const { template_id } = await client.createTemplate({ burnable: false });
            const { sale_id } = await client.createFullSale({}, { template_id });

            expect(await getSalesIds({ is_burnable: 'false' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by text data', async () => {
            await client.createFullSale();

            const { template_id } = await client.createTemplate({ immutable_data: JSON.stringify({ 'prop': 'TheValue' }) });
            const { sale_id } = await client.createFullSale({}, { template_id });

            expect(await getSalesIds({ 'data:text.prop': 'TheValue' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by number template_data', async () => {
            await client.createFullSale();

            const { template_id } = await client.createTemplate({ immutable_data: JSON.stringify({ 'prop': 1 }) });
            const { sale_id } = await client.createFullSale({}, { template_id });

            expect(await getSalesIds({ 'template_data:number.prop': '1' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by bool mutable_data', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({}, {
                mutable_data: JSON.stringify({ 'prop': 1 }),
            });

            expect(await getSalesIds({ 'mutable_data:bool.prop': 'true' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by untyped immutable_data', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({}, {
                immutable_data: JSON.stringify({ 'prop': 'this' }),
            });

            expect(await getSalesIds({ 'immutable_data.prop': 'this' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by data.name', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({}, {
                immutable_data: JSON.stringify({ name: 'Z' }),
            });

            expect(await getSalesIds({ 'data.name': 'Z' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by search (asset_names fast path)', async () => {
            const { collection_name } = await client.createCollection();

            await client.createFullSale({}, {
                template_id: (await client.createTemplate({ collection_name })).template_id,
            });

            const { template_id } = await client.createTemplate({ collection_name, immutable_data: JSON.stringify({ name: 'aTEST' }) });
            const { sale_id } = await client.createFullSale({ collection_name }, { template_id });

            expect(await getSalesIds({ search: 'test', collection_name }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by search with explicit template_id (template lookup path)', async () => {
            const { collection_name } = await client.createCollection();

            await client.createFullSale({}, {
                template_id: (await client.createTemplate({ collection_name })).template_id,
            });

            const { template_id } = await client.createTemplate({ collection_name, immutable_data: JSON.stringify({ name: 'aTEST' }) });
            const { sale_id } = await client.createFullSale({ collection_name }, { template_id });

            expect(await getSalesIds({ search: 'test', template_id: `${template_id}` }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by match_immutable_name', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({}, {
                immutable_data: JSON.stringify({ name: 'prefix_par%_tial_postfix' }),
            });

            expect(await getSalesIds({ 'match_immutable_name': 'par%_tial' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by match_mutable_name', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale({}, {
                mutable_data: JSON.stringify({ name: 'prefix_par%_tial_postfix' }),
            });

            expect(await getSalesIds({ 'match_mutable_name': 'par%_tial' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by match (template name)', async () => {
            await client.createFullSale();

            const { template_id } = await client.createTemplate({
                immutable_data: JSON.stringify({ name: 'prefix_par%_tial_postfix' }),
            });
            const { sale_id } = await client.createFullSale({}, { template_id });

            expect(await getSalesIds({ 'match': 'par%_tial' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by collection_whitelist', async () => {
            await client.createFullSale();

            const { collection_name } = await client.createCollection({ collection_name: 'x' });
            const { sale_id } = await client.createFullSale({ collection_name });

            expect(await getSalesIds({ collection_whitelist: 'x,abc' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by collection_whitelist with lists', async () => {
            await client.createFullList({ list_name: 'whitelist' }, { item_name: 'zz' });

            await client.createFullSale();

            const { collection_name } = await client.createCollection({ collection_name: 'zz' });
            const { sale_id } = await client.createFullSale({ collection_name });

            expect(await getSalesIds({ collection_whitelist: '$list:whitelist,abc' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by collection_blacklist', async () => {
            const { collection_name } = await client.createCollection({ collection_name: 'x' });
            await client.createFullSale({ collection_name });

            const { sale_id } = await client.createFullSale();

            expect(await getSalesIds({ collection_blacklist: 'x,abc' }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by id (sale_id)', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale();

            expect(await getSalesIds({ ids: `${sale_id},-1` }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by id range (sale_id)', async () => {
            await client.createFullSale();

            const lower_bound = `${client.getId()}`;

            const { sale_id } = await client.createFullSale();
            const upper_bound = `${client.getId()}`;

            await client.createFullSale();

            expect(await getSalesIds({ lower_bound, upper_bound }))
                .to.deep.equal([sale_id]);
        });

        txit('filters by date range', async () => {
            await client.createFullSale();

            const after = `${client.getId()}`;

            const { sale_id } = await client.createFullSale();
            const before = `${client.getId()}`;

            await client.createFullSale();

            expect(await getSalesIds({ after, before }))
                .to.deep.equal([sale_id]);
        });

        txit('returns count', async () => {
            await client.createFullSale();

            const { sale_id } = await client.createFullSale();

            const testContext = getTestContext(client);

            await client.refreshSalesFilters();

            const result = await getSalesV2Action({ ids: `${sale_id}`, count: 'true' }, testContext);

            expect(result).to.equal('1');
        });

        txit('orders ascending', async () => {
            const { sale_id: sale_id1 } = await client.createFullSale();

            const { sale_id: sale_id2 } = await client.createFullSale();

            expect(await getSalesIds({ order: 'asc' }))
                .to.deep.equal([sale_id1, sale_id2]);
        });

        txit('orders descending', async () => {
            const { sale_id: sale_id1 } = await client.createFullSale();

            const { sale_id: sale_id2 } = await client.createFullSale();

            expect(await getSalesIds({ order: 'desc' }))
                .to.deep.equal([sale_id2, sale_id1]);
        });

        txit('orders by sale_id', async () => {
            const sale_id2 = `${client.getId()}`;
            const { sale_id: sale_id1 } = await client.createFullSale();

            await client.createFullSale({ sale_id: sale_id2, created_at_time: sale_id2 });

            expect(await getSalesIds({ sort: 'sale_id' }))
                .to.deep.equal([sale_id1, sale_id2]);
        });

        txit('orders by created', async () => {
            const created_at_time = `${client.getId()}`;
            const { sale_id: sale_id1 } = await client.createFullSale({});

            const { sale_id: sale_id2 } = await client.createFullSale({ created_at_time });

            expect(await getSalesIds({ sort: 'created' }))
                .to.deep.equal([sale_id1, sale_id2]);
        });

        txit('orders by updated', async () => {
            const updated_at_time = `${client.getId()}`;
            const { sale_id: sale_id1 } = await client.createFullSale({});

            const { sale_id: sale_id2 } = await client.createFullSale({ updated_at_time });

            expect(await getSalesIds({ sort: 'updated' }))
                .to.deep.equal([sale_id1, sale_id2]);
        });

        txit('orders by price', async () => {
            const sale_id2 = `${client.getId()}`;
            const { sale_id: sale_id1 } = await client.createFullSale({ listing_price: 2 });

            await client.createFullSale({ listing_price: 1, sale_id: sale_id2 });

            expect(await getSalesIds({ sort: 'price' }))
                .to.deep.equal([sale_id1, sale_id2]);
        });

        txit('orders by template_mint', async () => {
            const { sale_id: sale_id1 } = await client.createFullSale({}, { template_mint: 2 });

            const { sale_id: sale_id2 } = await client.createFullSale({}, { template_mint: 1 });

            expect(await getSalesIds({ sort: 'template_mint' }))
                .to.deep.equal([sale_id1, sale_id2]);
        });

        txit('orders by template_mint asc', async () => {
            // Pins asc result-set order so a future re-introduction of the
            // ' + 0' planner workaround (removed in this change because the
            // 1.6.1 partial composite serves asc directly) can't silently
            // flip ordering.
            const { sale_id: sale_id1 } = await client.createFullSale({}, { template_mint: 1 });

            const { sale_id: sale_id2 } = await client.createFullSale({}, { template_mint: 2 });

            expect(await getSalesIds({ sort: 'template_mint', order: 'asc' }))
                .to.deep.equal([sale_id1, sale_id2]);
        });

        txit('orders by asset name', async () => {
            const { sale_id: sale_id1 } = await client.createFullSale({}, {
                immutable_data: JSON.stringify({ name: 'b' }),
            });

            const { sale_id: sale_id2 } = await client.createFullSale({}, {
                immutable_data: JSON.stringify({ name: 'a' }),
            });

            expect(await getSalesIds({ sort: 'name', order: 'asc' }))
                .to.deep.equal([sale_id2, sale_id1]);
        });

        txit('orders correctly when filtering by state', async () => {
            const sale_id2 = `${client.getId()}`;
            const { sale_id: sale_id1 } = await client.createFullSale({ listing_price: 2 });

            await client.createFullSale({ listing_price: 1, sale_id: sale_id2 });

            expect(await getSalesIds({ sort: 'price', state: '1' }))
                .to.deep.equal([sale_id1, sale_id2]);
        });

        txit('paginates', async () => {
            const { sale_id: sale_id1 } = await client.createFullSale();

            await client.createFullSale();

            expect(await getSalesIds({ page: '2', limit: '1' }))
                .to.deep.equal([sale_id1]);
        });

        txit('formats and fills result', async () => {
            await client.createFullSale();

            const testContext = getTestContext(client);

            await client.refreshSalesFilters();

            const [result] = await getSalesV2Action({}, testContext);

            expect(result).to.not.haveOwnProperty('raw_price');
            expect(result).to.haveOwnProperty('state');
            expect(result).to.haveOwnProperty('price');
            expect(result).to.haveOwnProperty('collection');
        });

        describe('main-GIN-filter sort hint', () => {
            // A GIN include-filter (here the `burned` flag, which produces the
            // `filter @> create_atomicmarket_sales_filter(...)` containment) combined
            // with a price, created, or updated sort must force the ' + 0' planner hint
            // onto the ORDER BY so the bounded GIN bitmap path is used instead of a
            // skew-unbounded backward btree scan of the sort column. This must hold even
            // though the flag never registers a strong filter, so the guard cannot depend
            // on the strong-filter count probe.
            // slowCount reproduces the production failure mode: on the large sold partition
            // the strong-filter count probe exceeds its 1000ms budget, so limitExecutionTime
            // resolves false and strongFilters stays empty. Delaying the count query here lets
            // the multi-value `&&` case be isolated to hasMainGinFilter alone, since small test
            // data would otherwise always classify the filter as strong.
            function captureContext(opts: { slowCount?: boolean } = {}): { ctx: any, queries: string[] } {
                const queries: string[] = [];
                const db = {
                    query: async (text: string, values?: any[]): Promise<any> => {
                        queries.push(text);
                        if (opts.slowCount && text.includes('COUNT(*)::INT ct')) {
                            await new Promise(resolve => setTimeout(resolve, 1100));
                        }
                        return client.query(text, values);
                    },
                };
                return { ctx: getTestContext(db as any), queries };
            }

            function listingQuery(queries: string[]): string {
                return queries.find(q => q.includes('atomicmarket_sales_filters listing') && q.includes('ORDER BY listing.')) ?? '';
            }

            txit('forces the + 0 hint on a price sort with a GIN filter', async () => {
                await client.createFullSale({}, { owner: null });

                await client.refreshSalesFilters();

                const { ctx, queries } = captureContext();
                await getSalesV2Action({ sort: 'price', burned: 'true' }, ctx);

                expect(listingQuery(queries)).to.include('ORDER BY listing.price + 0');
            });

            txit('forces the + 0 hint on a created sort with a GIN filter', async () => {
                await client.createFullSale({}, { owner: null });

                await client.refreshSalesFilters();

                const { ctx, queries } = captureContext();
                await getSalesV2Action({ sort: 'created', burned: 'true' }, ctx);

                expect(listingQuery(queries)).to.include('ORDER BY listing.created_at_time + 0');
            });

            txit('forces the + 0 hint on an updated sort with a GIN filter', async () => {
                await client.createFullSale({}, { owner: null });

                await client.refreshSalesFilters();

                const { ctx, queries } = captureContext();
                await getSalesV2Action({ sort: 'updated', burned: 'true' }, ctx);

                expect(listingQuery(queries)).to.include('ORDER BY listing.updated_at_time + 0');
            });

            txit('leaves a created sort without a main filter unhinted', async () => {
                await client.createFullSale();

                await client.refreshSalesFilters();

                const { ctx, queries } = captureContext();
                await getSalesV2Action({ sort: 'created' }, ctx);

                const listing = listingQuery(queries);
                expect(listing).to.include('ORDER BY listing.created_at_time');
                expect(listing).to.not.include('+ 0');
            });

            txit('leaves an updated sort without a main filter unhinted', async () => {
                await client.createFullSale();

                await client.refreshSalesFilters();

                const { ctx, queries } = captureContext();
                await getSalesV2Action({ sort: 'updated' }, ctx);

                const listing = listingQuery(queries);
                expect(listing).to.include('ORDER BY listing.updated_at_time');
                expect(listing).to.not.include('+ 0');
            });

            txit('leaves a sale_id sort with the same GIN filter unhinted', async () => {
                await client.createFullSale({}, { owner: null });

                await client.refreshSalesFilters();

                const { ctx, queries } = captureContext();
                await getSalesV2Action({ sort: 'sale_id', burned: 'true' }, ctx);

                const listing = listingQuery(queries);
                expect(listing).to.include('ORDER BY listing.sale_id');
                expect(listing).to.not.include('+ 0');
            });

            txit('forces the + 0 hint on a multi-value collection price sort when the count probe times out', async () => {
                const { collection_name } = await client.createCollection();
                await client.createFullSale({ collection_name });

                await client.refreshSalesFilters();

                // Two collection values take the multi-value `&&` branch; the timed-out count
                // probe leaves strongFilters empty, so only hasMainGinFilter can apply the hint.
                const { ctx, queries } = captureContext({ slowCount: true });
                await getSalesV2Action({ sort: 'price', collection_name: `${collection_name},zzz` }, ctx);

                expect(listingQuery(queries)).to.include('ORDER BY listing.price + 0');
            });

            txit('orders a GIN-filtered price sort descending', async () => {
                const { sale_id: sale_id1 } = await client.createFullSale({ listing_price: 2 }, { owner: null });

                const sale_id2 = `${client.getId()}`;
                await client.createFullSale({ listing_price: 1, sale_id: sale_id2 }, { owner: null });

                expect(await getSalesIds({ sort: 'price', burned: 'true' }))
                    .to.deep.equal([sale_id1, sale_id2]);
            });

            txit('orders a GIN-filtered created sort descending', async () => {
                const created_at_time = `${client.getId()}`;
                const { sale_id: sale_id1 } = await client.createFullSale({}, { owner: null });

                const { sale_id: sale_id2 } = await client.createFullSale({ created_at_time }, { owner: null });

                expect(await getSalesIds({ sort: 'created', burned: 'true' }))
                    .to.deep.equal([sale_id1, sale_id2]);
            });

            txit('orders a GIN-filtered updated sort descending', async () => {
                const updated_at_time = `${client.getId()}`;
                const { sale_id: sale_id1 } = await client.createFullSale({}, { owner: null });

                const { sale_id: sale_id2 } = await client.createFullSale({ updated_at_time }, { owner: null });

                expect(await getSalesIds({ sort: 'updated', burned: 'true' }))
                    .to.deep.equal([sale_id1, sale_id2]);
            });
        });

        describe('with template_blacklist arg', () => {
            txit('filters out sales that contain the template id', async () => {
                const included = await client.createTemplate();
                const { sale_id: sale_id1 } = await client.createFullSale({}, {
                    template_id: included.template_id,
                });

                const { sale_id: sale_id2 } = await client.createFullSale({}, {});

                const excludedTemplate = await client.createTemplate();
                await client.createFullSale({}, {
                    template_id: excludedTemplate.template_id,
                });

                expect((await getSalesIds({ template_blacklist: `${excludedTemplate.template_id}` })).sort())
                    .to.deep.equal([sale_id1, sale_id2].sort());
            });

            txit('drops only the sales where no asset has a template for null', async () => {
                const { template_id } = await client.createTemplate();
                const { sale_id: bundle, offer_id } = await client.createFullSale({}, { template_id });
                await client.createOfferAsset({ offer_id, index: 2 });

                await client.createFullSale();

                expect(await getSalesIds({ template_blacklist: 'null' }))
                    .to.deep.equal([bundle]);
            });
        });

        describe('with null in a template_id list', () => {
            txit('matches the template by name and the sales with no template by asset name with a search', async () => {
                const { template_id } = await client.createTemplate({ immutable_data: JSON.stringify({ name: 'aTEST' }) });
                const { sale_id: withTemplate } = await client.createFullSale({}, { template_id });

                const { sale_id: noTemplateMatch } = await client.createFullSale({}, {
                    immutable_data: JSON.stringify({ name: 'bTEST' }),
                });

                await client.createFullSale({}, {
                    immutable_data: JSON.stringify({ name: 'other' }),
                });

                expect((await getSalesIds({ template_id: `${template_id},null`, search: 'test' })).sort())
                    .to.deep.equal([withTemplate, noTemplateMatch].sort());
            });

            txit('matches the sales with one of the templates or with no template', async () => {
                const { template_id } = await client.createTemplate();
                const { sale_id: withTemplate } = await client.createFullSale({}, { template_id });

                await client.createFullSale({}, {
                    template_id: (await client.createTemplate()).template_id,
                });

                const { sale_id: noTemplate } = await client.createFullSale();

                expect((await getSalesIds({ template_id: `${template_id},null` })).sort())
                    .to.deep.equal([withTemplate, noTemplate].sort());
            });

            txit('keeps the collection filter for the sales with no template', async () => {
                const { template_id, collection_name } = await client.createTemplate();
                const { sale_id: withTemplate } = await client.createFullSale({ collection_name }, { template_id });
                const { sale_id: noTemplate } = await client.createFullSale({ collection_name });

                await client.createFullSale();

                expect((await getSalesIds({ template_id: `${template_id},null`, collection_name })).sort())
                    .to.deep.equal([withTemplate, noTemplate].sort());
            });

            txit('matches the sales with no template for null,null', async () => {
                await client.createFullSale({}, {
                    template_id: (await client.createTemplate()).template_id,
                });

                const { sale_id } = await client.createFullSale();

                expect(await getSalesIds({ template_id: 'null,null' }))
                    .to.deep.equal([sale_id]);
            });
        });
    });

    defineEffectiveMintSuite({
        client,
        txit,
        makeListing: async (collectionName, assets, templateMint) => {
            const {offer_id} = await client.createOffer();
            for (const [i, spec] of assets.entries()) {
                const asset_id = await createMintAsset(client, collectionName, spec);
                await client.createOfferAsset({offer_id, asset_id, index: i + 1});
            }

            return (await client.createSale({
                offer_id, collection_name: collectionName,
                ...(templateMint === undefined ? {} : {template_mint: `[${templateMint},${templateMint}]`}),
            })).sale_id;
        },
        query: async (values) => await getSalesIds(values),
        count: async (values) => {
            await client.refreshSalesFilters();

            return Number(await getSalesCountV2Action({...values}, getTestContext(client)));
        },
    });

    describe('effective mint stored range of the sales filter table', () => {
        async function unlinkedSale(collectionName: string, templateMint: number): Promise<number> {
            const { offer_id } = await client.createOffer();
            const asset_id = await createMintAsset(client, collectionName, { template: templateMint });
            await client.createOfferAsset({ offer_id, asset_id });

            return (await client.createSale({ offer_id, collection_name: collectionName })).sale_id;
        }

        async function storeRange(sale_id: number, range: string): Promise<void> {
            await client.query('UPDATE atomicmarket_sales_filters SET template_mint = $2 WHERE sale_id = $1', [sale_id, range]);
        }

        // The query runs without a refresh, so the stored range the update wrote is the one read.
        txit('reads the stored range of an unlinked listing, not its assets', async () => {
            const c = (await client.createCollection()).collection_name;
            const storedOut = await unlinkedSale(c, 5);
            const storedIn = await unlinkedSale(c, 500);
            await client.refreshSalesFilters();
            await storeRange(storedOut, '[500,500]');
            await storeRange(storedIn, '[5,5]');

            const norefresh = { refresh: false };
            const range = { collection_name: c, min_effective_mint: '4', max_effective_mint: '6' };

            expect(await getSalesIds(range, norefresh)).to.deep.equal([storedIn]);
            expect(await getSalesIds({ collection_name: c, sort: 'effective_mint', order: 'asc' }, norefresh))
                .to.deep.equal([storedIn, storedOut]);
        });

        txit('reads the assets of a listing whose stored range is null', async () => {
            const c = (await client.createCollection()).collection_name;
            const sale = await unlinkedSale(c, 5);
            await client.refreshSalesFilters();
            await client.query('UPDATE atomicmarket_sales_filters SET template_mint = NULL WHERE sale_id = $1', [sale]);

            expect(await getSalesIds({ collection_name: c, min_effective_mint: '4', max_effective_mint: '6' }, { refresh: false }))
                .to.deep.equal([sale]);
        });
    });

    describe('effective mint sort with a state filter', () => {
        async function listedSale(collectionName: string, spec: MintAssetSpec): Promise<number> {
            const { offer_id } = await client.createOffer();
            const asset_id = await createMintAsset(client, collectionName, spec);
            await client.createOfferAsset({ offer_id, asset_id });

            return (await client.createSale({ offer_id, collection_name: collectionName })).sale_id;
        }

        txit('orders and paginates through the state recheck', async () => {
            const c = (await client.createCollection()).collection_name;
            const high = await listedSale(c, { template: 30 });
            const low = await listedSale(c, { original: 2, template: 99 });
            const middle = await listedSale(c, { original: 8 });
            await listedSale(c, {});

            const params = { collection_name: c, state: String(SaleApiState.LISTED), sort: 'effective_mint', order: 'asc' };

            expect(await getSalesIds(params)).to.deep.equal([low, middle, high]);
            expect(await getSalesIds({ ...params, limit: '1', page: '2' })).to.deep.equal([middle]);
            expect(await getSalesIds({ ...params, min_effective_mint: '1', max_effective_mint: '10' }))
                .to.deep.equal([low, middle]);
        });
    });

    afterAll(async () => {
        await client.end();
    });
});
