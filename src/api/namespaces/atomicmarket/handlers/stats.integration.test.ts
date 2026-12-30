import { afterAll, describe, expect } from 'vitest';
import {initAtomicMarketTest} from '../test';
import {getTestContext} from '../../../../utils/test';
import {getTemplateDepthAction, getTemplateStatsAction} from './stats';
import {TemplateBuyofferState} from '../../../../filler/handlers/atomicmarket';
import {rejects} from 'node:assert/strict';
import {getSalesV2Action} from './sales2';
import {SaleApiState} from '../index';
import {clearMarketVersionCache} from '../market-version';
import {OfferState} from '../../../../filler/handlers/atomicassets';

const {client, txit} = initAtomicMarketTest();

describe('AtomicMarket Stats API', () => {
    describe('getTemplateDepthAction', () => {
        txit('preserves empty and one-sided books, exact prices, ties, bundles and the spread', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'OTHER'});
            const {template_id, collection_name} = await client.createTemplate();
            const ctx = getTestContext(client, {template_id});
            const depth = () => getTemplateDepthAction({symbol: 'TEST'}, ctx);
            const empty = {total: '0', level_count: '0', levels: []};
            const initial = await depth();
            expect(initial.bids).to.deep.equal(empty);
            expect(initial.asks).to.deep.equal(empty);
            expect(initial.spread).to.equal(null);
            expect(initial.symbol).to.deep.equal({token_symbol: 'TEST', token_precision: 8, token_contract: 'tctest'});

            const bid = {template_id, collection_name, state: TemplateBuyofferState.LISTED, price: '9007199254740993'};
            await client.createTemplateBuyOffer({...bid, state: TemplateBuyofferState.CANCELED});
            await client.createTemplateBuyOffer({...bid, state: TemplateBuyofferState.SOLD});
            await client.createTemplateBuyOffer({...bid, token_symbol: 'OTHER'});
            await client.createTemplateBuyOffer({...bid, template_id: (await client.createTemplate()).template_id});
            const sale = {collection_name, listing_price: '9007199254740994'};
            const bundle = await client.createFullSale(sale, {template_id});
            const extra = await client.createAsset({collection_name, template_id});
            await client.createOfferAsset({offer_id: bundle.offer_id, asset_id: extra.asset_id, index: 2});
            await client.createFullSale(sale, {template_id});
            await client.createFullSale({...sale, listing_price: '9007199254740995'}, {template_id});
            await client.createFullSale({...sale, listing_symbol: 'OTHER', settlement_symbol: 'OTHER'}, {template_id});
            const stale = await client.createFullSale(sale, {template_id});
            await client.refreshSalesFilters();
            await client.query('UPDATE atomicassets_offers SET state = $1 WHERE offer_id = $2', [OfferState.ACCEPTED, stale.offer_id]);
            const asksOnly = await depth();
            expect(asksOnly.bids).to.deep.equal(empty);
            expect(asksOnly.spread).to.equal(null);
            expect(asksOnly.asks).to.deep.equal({total: '3', level_count: '2', levels: [
                {price: '9007199254740994', count: '2', cumulative_count: '2'},
                {price: '9007199254740995', count: '1', cumulative_count: '3'}
            ]});
            await client.createTemplateBuyOffer(bid);
            await client.createTemplateBuyOffer(bid);
            await client.createTemplateBuyOffer({...bid, price: 1});
            const both = await depth();
            expect(both.bids).to.deep.equal({total: '3', level_count: '2', levels: [
                {price: bid.price, count: '2', cumulative_count: '2'},
                {price: '1', count: '1', cumulative_count: '3'}
            ]});
            expect(both.spread).to.equal('1');
            const blocked = await getTemplateDepthAction({symbol: 'TEST', collection_blacklist: collection_name}, ctx);
            expect(blocked.bids).to.deep.equal(empty);
            expect(blocked.asks).to.deep.equal(empty);
            await client.query('UPDATE atomicmarket_sales SET state = $1 WHERE collection_name = $2', [SaleApiState.SOLD, collection_name]);
            const bidsOnly = await depth();
            expect(bidsOnly.bids).to.deep.equal(both.bids);
            expect(bidsOnly.asks).to.deep.equal(empty);
            expect(bidsOnly.spread).to.equal(null);
        });

        txit('aggregates both books beyond 100 orders before limiting levels', async () => {
            await client.createContractReader();
            const {template_id, collection_name, schema_name} = await client.createTemplate();
            const ctx = getTestContext(client, {template_id});
            for (let i = 1; i <= 105; i++) {
                await client.createTemplateBuyOffer({template_id, collection_name, state: TemplateBuyofferState.LISTED, price: i});
                await client.createFullSale({collection_name, listing_price: i + 105}, {template_id, schema_name});
            }
            await client.refreshSalesFilters();
            const all = await getTemplateDepthAction({symbol: 'TEST'}, ctx);
            const sampled = await getTemplateDepthAction({symbol: 'TEST', limit: '4'}, ctx);
            for (const side of ['bids', 'asks'] as const) {
                expect(all[side].levels).to.have.length(105);
                expect(sampled[side]).to.include({total: '105', level_count: '105'});
                expect(sampled[side].levels).to.deep.equal([0, 35, 70, 104].map(i => all[side].levels[i]));
            }
            expect(sampled.spread).to.equal('1');
        });

        for (const {version, prices} of [
            {version: '1.3.6', prices: ['5', '10']},
            {version: '2.0.0', prices: ['10']}
        ]) {
            txit(`${prices.length > 1 ? 'counts' : 'leaves out'} bundles on market version ${version}`, async () => {
                await client.createContractReader();
                await client.query(`
                    INSERT INTO atomicmarket_config (market_contract, assets_contract, delphi_contract, version,
                        maker_market_fee, taker_market_fee, minimum_auction_duration, maximum_auction_duration,
                        minimum_bid_increase, auction_reset_duration)
                    VALUES ('amtest', 'aatest', 'dotest', $1, 0.01, 0.01, 3600, 2592000, 0.1, 120)
                `, [version]);
                clearMarketVersionCache();
                try {
                    const {template_id, collection_name} = await client.createTemplate();
                    const bundle = await client.createFullSale({collection_name, listing_price: 5}, {template_id});
                    const extra = await client.createAsset({collection_name});
                    await client.createOfferAsset({offer_id: bundle.offer_id, asset_id: extra.asset_id, index: 2});
                    await client.createFullSale({collection_name, listing_price: 10}, {template_id});
                    await client.createTemplateBuyOffer({template_id, collection_name, state: TemplateBuyofferState.LISTED, price: 7});
                    await client.refreshSalesFilters();

                    const depth = await getTemplateDepthAction({symbol: 'TEST'}, getTestContext(client, {template_id}));
                    expect(depth.asks.levels.map(level => level.price)).to.deep.equal(prices);
                    expect(depth.asks).to.include({total: String(prices.length), level_count: String(prices.length)});
                    expect(depth.spread).to.equal(String(Number(prices[0]) - 7));
                } finally {
                    // The rollback removes the version, and other tests expect none.
                    clearMarketVersionCache();
                }
            });
        }

        describe('asks listed in another currency', () => {
            async function seedBook(invert: boolean): Promise<() => ReturnType<typeof getTemplateDepthAction>> {
                await client.createContractReader();
                await client.createToken({token_symbol: 'WAX'});
                await client.query(`
                    INSERT INTO delphioracle_pairs (contract, delphi_pair_name, median, median_precision,
                        base_symbol, base_precision, quote_symbol, quote_precision, updated_at_block, updated_at_time)
                    VALUES ('dotest', 'usdwax', 4, 0, 'USD', 8, 'WAX', 8, 1, 1)
                `);
                await client.query(`
                    INSERT INTO atomicmarket_symbol_pairs (market_contract, listing_symbol, settlement_symbol,
                        delphi_contract, delphi_pair_name, invert_delphi_pair)
                    VALUES ('amtest', 'USD', 'WAX', 'dotest', 'usdwax', $1)
                `, [invert]);
                const {template_id, collection_name} = await client.createTemplate();
                const sale = {collection_name, settlement_symbol: 'WAX'};
                await client.createFullSale({...sale, listing_symbol: 'USD', listing_price: 40}, {template_id});
                await client.createFullSale({...sale, listing_symbol: 'WAX', listing_price: 1000}, {template_id});
                await client.createTemplateBuyOffer({template_id, collection_name, token_symbol: 'WAX',
                    state: TemplateBuyofferState.LISTED, price: 100});
                await client.refreshSalesFilters();
                return () => getTemplateDepthAction({symbol: 'WAX'}, getTestContext(client, {template_id}));
            }

            for (const invert of [true, false]) {
                txit(`counts them with a median of exactly 1 (${invert ? 'inverted' : 'direct'} pair)`, async () => {
                    const depth = await seedBook(invert);
                    await client.query('UPDATE delphioracle_pairs SET median = 1');

                    const {asks} = await depth();
                    expect(asks.total).to.equal('2');
                    expect(asks.levels[0]).to.include({price: '40', count: '1'});
                });
            }

            for (const {invert, converted} of [{invert: true, converted: '160'}, {invert: false, converted: '10'}]) {
                for (const {name, sql} of [
                    {name: 'the pair is missing', sql: 'DELETE FROM atomicmarket_symbol_pairs'},
                    {name: 'the median is missing', sql: 'UPDATE delphioracle_pairs SET median = NULL'},
                    {name: 'the median is zero', sql: 'UPDATE delphioracle_pairs SET median = 0'},
                    {name: 'the median is negative', sql: 'UPDATE delphioracle_pairs SET median = -4'}
                ]) {
                    txit(`leaves them out when ${name} (${invert ? 'inverted' : 'direct'} pair)`, async () => {
                        const depth = await seedBook(invert);
                        const before = await depth();
                        expect(before.asks.total).to.equal('2');
                        expect(before.asks.levels[0].price).to.equal(converted);

                        await client.query(sql);
                        const after = await depth();
                        expect(after.asks).to.deep.equal({total: '1', level_count: '1',
                            levels: [{price: '1000', count: '1', cumulative_count: '1'}]});
                        expect(after.bids).to.deep.equal(before.bids);
                        expect(after.spread).to.equal('900');
                    });
                }
            }
        });

        txit('rejects invalid template IDs, unknown or missing symbols and out-of-range limits', async () => {
            const ctx = getTestContext(client, {template_id: '906983'});
            for (const template_id of ['null', '1,2', '-1', '9223372036854775808']) {
                await rejects(getTemplateDepthAction({symbol: 'TEST'}, getTestContext(client, {template_id})), {code: 400});
            }
            await rejects(getTemplateDepthAction({}, ctx), {code: 400});
            await rejects(getTemplateDepthAction({symbol: 'UNKNOWN'}, ctx), {code: 400});
            for (const limit of ['1', '1001']) {
                await rejects(getTemplateDepthAction({symbol: 'TEST', limit}, ctx), {code: 400});
            }
        });
    });

    describe('getTemplateStatsAction', () => {
        txit('optionally summarizes current listings independently of historical time and paginates eligible templates', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'TOKEN1'});
            await client.createToken({token_symbol: 'TOKEN2'});
            const empty = await client.createTemplate();
            const listed = await client.createTemplate();
            const context = getTestContext(client);
            const base = {collection_name: listed.collection_name, listing_symbol: 'TOKEN1', settlement_symbol: 'TOKEN1', listing_price: 42};
            const bundle = await client.createFullSale({...base, state: SaleApiState.LISTED, created_at_time: 1}, {template_id: listed.template_id});
            const extra = await client.createAsset({collection_name: listed.collection_name, template_id: listed.template_id});
            await client.createOfferAsset({offer_id: bundle.offer_id, asset_id: extra.asset_id, index: 2});
            await client.createFullSale({...base, state: SaleApiState.SOLD, final_price: 1}, {template_id: listed.template_id});
            await client.createFullSale({...base, state: SaleApiState.CANCELED}, {template_id: listed.template_id});
            await client.createFullSale({...base, collection_name: empty.collection_name, listing_symbol: 'TOKEN2', settlement_symbol: 'TOKEN2'}, {template_id: empty.template_id});
            await client.refreshSalesFilters();
            await client.refreshStatsMarket();

            const plain = await getTemplateStatsAction({symbol: 'TOKEN1'}, context);
            expect(plain.results[0]).not.to.have.property('listing_count');
            const all = await getTemplateStatsAction({symbol: 'TOKEN1', include_listings: 'true', after: '100'}, context);
            const noListing = all.results.find((r: any) => r.template.template_id === empty.template_id);
            expect(noListing).to.include({listing_count: '0', lowest_listing_price: null});
            const active = all.results.find((r: any) => r.template.template_id === listed.template_id);
            expect(active.listing_count).to.equal('1');
            expect(active.lowest_listing_price).to.include({amount: '42', token_symbol: 'TOKEN1'});
            const page = await getTemplateStatsAction({
                symbol: 'TOKEN1', include_listings: 'true', hide_unlisted_templates: 'true', limit: '1'
            }, context);
            expect(page.results.map((r: any) => r.template.template_id)).to.deep.equal([listed.template_id]);
            const blocked = await getTemplateStatsAction({
                symbol: 'TOKEN1', include_listings: 'true', hide_unlisted_templates: 'true',
                collection_blacklist: listed.collection_name
            }, context);
            expect(blocked.results).to.have.length(0);
        });

        txit('bounds listing eligibility by the requested collection and matches the v2 sale summaries', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'TOKEN1'});
            const selected = await client.createTemplate();
            const unrelated = await client.createTemplate();
            for (const [template, price] of [[selected, 37], [selected, 11], [unrelated, 1]] as const) {
                await client.createFullSale({
                    collection_name: template.collection_name, listing_symbol: 'TOKEN1',
                    settlement_symbol: 'TOKEN1', listing_price: price
                }, {template_id: template.template_id, schema_name: template.schema_name});
            }
            await client.refreshSalesFilters();
            const queries: string[] = [];
            const db = {
                fetchOne: client.fetchOne.bind(client),
                query: async (text: string, values?: any[]): Promise<any> => {
                    queries.push(text);
                    return client.query(text, values);
                }
            };
            const filters = {symbol: 'TOKEN1', collection_name: selected.collection_name};
            const {results} = await getTemplateStatsAction({
                ...filters, include_listings: 'true', hide_unlisted_templates: 'true', limit: '1'
            }, getTestContext(db));
            const sales = await getSalesV2Action({
                ...filters, template_id: selected.template_id, state: String(SaleApiState.LISTED), sort: 'price', order: 'asc'
            }, getTestContext(client));
            expect(sales).to.have.length(2);
            expect(results).to.have.length(1);
            expect(results[0].template.template_id).to.equal(selected.template_id);
            expect(results[0].listing_count).to.equal(String(sales.length));
            expect(results[0].lowest_listing_price).to.deep.equal(sales[0].price);
            const membership = queries.find(sql => sql.includes('atomicmarket_stats_prices_master'));
            expect(membership).to.include("listing.filter @> ARRAY['t' || candidate.template_id]");
            expect(queries.filter(sql => sql.includes('atomicmarket_sales_filters listing'))).to.have.length(1);

            const scoped = await getTemplateStatsAction({
                symbol: 'TOKEN1', include_listings: 'true', hide_unlisted_templates: 'true',
                ids: unrelated.template_id, template_id: selected.template_id, schema_name: selected.schema_name,
                collection_whitelist: selected.collection_name
            }, getTestContext(client));
            expect(scoped.results.map((row: any) => row.template.template_id)).to.deep.equal([selected.template_id]);

            queries.length = 0;
            const later = await getTemplateStatsAction({
                symbol: 'TOKEN1', include_listings: 'true', page: '2', limit: '1'
            }, getTestContext(db));
            expect(later.results.map((row: any) => row.template.template_id)).to.deep.equal([unrelated.template_id]);
            const pageQuery = queries.find(sql => sql.includes('atomicmarket_stats_prices_master'));
            expect(pageQuery).to.match(/LIMIT \$\d+ OFFSET \$\d+\s*\) candidate\s+LEFT JOIN LATERAL/);
        });

        txit('filters the full floor inclusively before paging and keeps all eligible listings', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'WAX', token_precision: 2});
            const cheap = await client.createTemplate();
            const exact = await client.createTemplate();
            const other = await client.createTemplate();
            const empty = await client.createTemplate();
            for (const [template, amount] of [[cheap, 1000], [cheap, 1200], [exact, 1201], [exact, 1500], [other, 1201]] as const) {
                await client.createFullSale({
                    collection_name: template.collection_name, listing_symbol: 'WAX', settlement_symbol: 'WAX', listing_price: amount
                }, {template_id: template.template_id, schema_name: template.schema_name});
            }
            await client.refreshSalesFilters();
            const ctx = getTestContext(client);
            const stats = (params: Record<string, string | number>) => getTemplateStatsAction({symbol: 'WAX', ...params}, ctx);
            const ids = async (params: Record<string, string | number>) =>
                (await stats(params)).results.map((row: any) => row.template.template_id);
            const bounds = {min_price: '12.01', max_price: '12.01', limit: '1'};
            const first = await stats({...bounds, include_listings: 'true'});
            expect(first.results).to.have.length(1);
            expect(first.results[0].template.template_id).to.equal(exact.template_id);
            expect(first.results[0].listing_count).to.equal('2');
            expect(first.results[0].lowest_listing_price.amount).to.equal('1201');
            expect(await ids({...bounds, page: '2', sort: 'sales'})).to.deep.equal([other.template_id]);
            expect(await ids({min_price: '12'})).to.deep.equal([exact.template_id, other.template_id]);
            expect(await ids({max_price: '10'})).to.deep.equal([cheap.template_id]);
            expect(await ids({max_price: 0})).to.deep.equal([]);
            expect(await ids({min_price: '0'})).to.deep.equal([cheap.template_id, exact.template_id, other.template_id]);
            const ascending = await stats({sort: 'price', order: 'asc'});
            expect(ascending.results[0]).not.to.have.property('listing_count');
            expect(ascending.results[0]).not.to.have.property('lowest_listing_price');
            expect(ascending.results.map((row: any) => row.template.template_id))
                .to.deep.equal([cheap.template_id, exact.template_id, other.template_id, empty.template_id]);
            expect(await ids({sort: 'price', order: 'desc'}))
                .to.deep.equal([exact.template_id, other.template_id, cheap.template_id, empty.template_id]);
            expect(await ids({sort: 'price', hide_unlisted_templates: 'true'}))
                .to.deep.equal([exact.template_id, other.template_id, cheap.template_id]);
            expect(await ids({...bounds, sort: 'price', page: '2'})).to.deep.equal([other.template_id]);
        });

        txit('sorts displayed names before pagination with unnamed templates last in both directions', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'WAX', token_precision: 0});
            const unnamed = await client.createTemplate();
            const zebra = await client.createTemplate({mutable_data: {name: 'Aardvark'}, immutable_data: {name: 'Zebra'}});
            const first = await client.createTemplate({mutable_data: {name: 'Apple'}});
            const second = await client.createTemplate({immutable_data: {name: 'Apple'}});
            for (const template of [zebra, first, second]) {
                await client.createFullSale({
                    collection_name: template.collection_name, listing_symbol: 'WAX', settlement_symbol: 'WAX', listing_price: 10
                }, {template_id: template.template_id, schema_name: template.schema_name});
            }
            await client.refreshSalesFilters();
            const ids = async (params: Record<string, string>) => {
                const {results} = await getTemplateStatsAction({symbol: 'WAX', sort: 'name', ...params}, getTestContext(client));
                return results.map((row: any) => row.template.template_id);
            };
            expect(await ids({order: 'asc'})).to.deep.equal([first.template_id, second.template_id, zebra.template_id, unnamed.template_id]);
            expect(await ids({order: 'desc', include_listings: 'true'}))
                .to.deep.equal([zebra.template_id, first.template_id, second.template_id, unnamed.template_id]);
            expect(await ids({order: 'asc', min_price: '10', limit: '1', page: '2'})).to.deep.equal([second.template_id]);
        });

        txit('sorts numeric listing counts before pagination with stable ties and optional summaries', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'WAX', token_precision: 0});
            await client.createToken({token_symbol: 'USD'});
            const templates = [];
            for (const count of [2, 10, 2, 0]) {
                const template = await client.createTemplate();
                templates.push(template.template_id);
                const symbol = count ? 'WAX' : 'USD';
                for (let i = 0; i < (count || 1); i++) {
                    await client.createFullSale({
                        collection_name: template.collection_name, listing_symbol: symbol, settlement_symbol: symbol,
                        listing_price: count + i
                    }, {template_id: template.template_id, schema_name: template.schema_name});
                }
            }
            await client.refreshSalesFilters();
            const [first, many, second, unlisted] = templates;
            const ctx = getTestContext(client);
            const stats = async (params: Record<string, string>) => (await getTemplateStatsAction({
                symbol: 'WAX', sort: 'listing_count', after: '9999999999999', ...params
            }, ctx)).results;
            const ids = (rows: any[]) => rows.map(row => row.template.template_id);
            const descending = await stats({});
            expect(ids(descending)).to.deep.equal([many, first, second, unlisted]);
            expect(descending[0]).not.to.have.property('listing_count');
            expect(descending[0]).not.to.have.property('lowest_listing_price');
            const ascending = await stats({order: 'asc', include_listings: 'true'});
            expect(ids(ascending)).to.deep.equal([unlisted, first, second, many]);
            expect(ascending.map((row: any) => row.listing_count)).to.deep.equal(['0', '2', '2', '10']);
            expect(await stats({order: 'asc', hide_unlisted_templates: 'true', limit: '1'}))
                .to.deep.equal([descending[1]]);
            const page = {order: 'desc', limit: '1', include_listings: 'true'};
            expect(ids(await stats({...page, page: '2'}))).to.deep.equal([first]);
            expect(ids(await stats({...page, page: '3'}))).to.deep.equal([second]);
            const exact = {min_listing_count: '2', max_listing_count: '2', limit: '1'};
            expect(ids(await stats(exact))).to.deep.equal([first]);
            expect(ids(await stats({...exact, page: '2', include_listings: 'true'}))).to.deep.equal([second]);
            expect(ids(await stats({max_listing_count: '0', sort: 'volume'}))).to.deep.equal([unlisted]);
            expect(await stats({max_listing_count: '0', hide_unlisted_templates: 'true'})).to.be.empty;
            expect(ids(await stats({min_listing_count: '3', sort: 'price'}))).to.deep.equal([many]);
            expect(ids(await stats({max_listing_count: '2', min_price: '2', sort: 'sales'}))).to.deep.equal([first, second]);
            const bounded = await stats({...page, max_price: '2', min_listing_count: '2'});
            expect(ids(bounded)).to.deep.equal([first]);
            expect(bounded[0].listing_count).to.equal('2');
            expect(ids(await stats({min_price: '2', order: 'asc'}))).to.deep.equal([first, second, many]);
        });

        txit('ranks price-qualified templates by historical volume or sales within the time window', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'WAX', token_precision: 0});
            const idle = await client.createTemplate();
            const frequent = await client.createTemplate();
            const valuable = await client.createTemplate();
            for (const [template, amounts] of [[frequent, [2, 3]], [valuable, [10]]] as const) {
                const sale = {
                    collection_name: template.collection_name, listing_symbol: 'WAX', settlement_symbol: 'WAX', listing_price: 12
                };
                const asset = {template_id: template.template_id, schema_name: template.schema_name};
                await client.createFullSale({...sale, created_at_time: 1}, asset);
                for (const amount of [...amounts, 100]) {
                    await client.createFullSale({
                        ...sale, final_price: amount, state: SaleApiState.SOLD, updated_at_time: amount === 100 ? 1 : 50
                    }, asset);
                }
            }
            await client.refreshSalesFilters();
            await client.refreshStatsMarket();
            const ctx = getTestContext(client);
            const filters = {symbol: 'WAX', min_price: '12', after: '10', before: '100', limit: '1'};
            const volume = await getTemplateStatsAction(filters, ctx);
            expect(volume.results[0].template.template_id).to.equal(valuable.template_id);
            expect(volume.results[0]).to.include({volume: '10', sales: '1'});
            const sales = await getTemplateStatsAction({...filters, sort: 'sales', include_listings: 'true'}, ctx);
            expect(sales.results[0].template.template_id).to.equal(frequent.template_id);
            expect(sales.results[0]).to.include({volume: '5', sales: '2', listing_count: '1'});
            const ranked = async (params: Record<string, string | number>) => {
                const result = await getTemplateStatsAction({...filters, ...params}, ctx);
                return result.results.map((row: any) => row.template.template_id);
            };
            expect(await ranked({order: 'asc'})).to.deep.equal([frequent.template_id]);
            expect(await ranked({sort: 'sales', order: 'asc', include_listings: 'true'})).to.deep.equal([valuable.template_id]);
            expect(await ranked({min_sales: 2, max_sales: 2, min_listing_count: 1, max_listing_count: 1}))
                .to.deep.equal([frequent.template_id]);
            expect(await ranked({min_price: '', max_sales: 0})).to.deep.equal([idle.template_id]);
            expect(await ranked({min_price: '', sort: 'sales', order: 'asc', min_sales: '1', page: '2'}))
                .to.deep.equal([frequent.template_id]);
            for (const sort of ['price', 'listing_count']) {
                const page = await getTemplateStatsAction({...filters, sort, page: '2'}, ctx);
                expect(page.results[0].template.template_id).to.equal(valuable.template_id);
                expect(page.results[0]).to.include({sales: '1', volume: '10'});
                expect(await ranked({sort, max_sales: '1'})).to.deep.equal([valuable.template_id]);
            }
            expect(await ranked({min_sales: '3'})).to.be.empty;
            expect(await ranked({min_sales: '3', after: ''})).to.deep.equal([frequent.template_id]);
        });

        txit('fills a short leaders page past excluded sales and into zero-activity listings', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'WAX'});
            const templates = [];
            for (let i = 0; i < 7; i++) {
                const template = await client.createTemplate();
                templates.push(template);
                const asset = {template_id: template.template_id, schema_name: template.schema_name};
                const sale = {
                    collection_name: template.collection_name, listing_symbol: 'WAX', settlement_symbol: 'WAX', listing_price: 10
                };
                if (i < 6) {
                    await client.createFullSale({...sale, state: SaleApiState.SOLD, final_price: 10, updated_at_time: 50}, asset);
                }
                if (i >= 3) await client.createFullSale(sale, asset);
            }
            await client.refreshStatsMarket();
            await client.refreshSalesFilters();
            const ctx = getTestContext(client);
            const params = {
                symbol: 'WAX', sort: 'sales', after: '10', include_listings: 'true', hide_unlisted_templates: 'true',
                collection_blacklist: templates[3].collection_name, limit: '1'
            };
            // The first four templates tie on sales but none qualifies.
            const all = await getTemplateStatsAction({...params, limit: '10'}, ctx);
            expect(all.results.map((row: any) => row.template.template_id)).to.deep.equal(templates.slice(4).map(t => t.template_id));
            expect(all.results[2]).to.include({sales: '0', volume: '0', listing_count: '1'});
            for (let page = 1; page <= 4; page++) {
                const result = await getTemplateStatsAction({...params, page: String(page)}, ctx);
                expect(result.results).to.deep.equal(all.results.slice(page - 1, page));
            }
        });

        txit('rejects invalid ranges and sort directions', async () => {
            for (const params of [{min_price: '-1'}, {max_price: 'abc'}, {min_price: '12', max_price: '10'},
                {min_sales: '-1'}, {max_sales: '1.5'}, {min_sales: '2', max_sales: '1'},
                {min_listing_count: 'invalid'}, {max_listing_count: -1}, {min_listing_count: '2', max_listing_count: '1'},
                {sort: 'price', order: 'sideways'}]) {
                try {
                    await getTemplateStatsAction({symbol: 'WAX', ...params}, getTestContext(client));
                    expect.fail('expected a validation error');
                } catch (error) {
                    expect(error.code).to.equal(400);
                }
            }
        });

        txit('uses v2 indexed order and converts the winner at the current exchange rate', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'WAX'});
            await client.createToken({token_symbol: 'USD'});
            await client.query(`
                INSERT INTO delphioracle_pairs (contract, delphi_pair_name, median, median_precision,
                    base_symbol, base_precision, quote_symbol, quote_precision, updated_at_block, updated_at_time)
                VALUES ('dotest', 'usdwax', 8, 0, 'USD', 8, 'WAX', 8, 1, 1)
            `);
            await client.query(`
                INSERT INTO atomicmarket_symbol_pairs (market_contract, listing_symbol, settlement_symbol,
                    delphi_contract, delphi_pair_name, invert_delphi_pair)
                VALUES ('amtest', 'USD', 'WAX', 'dotest', 'usdwax', true)
            `);
            const {template_id, collection_name, schema_name} = await client.createTemplate();
            const base = {collection_name, settlement_symbol: 'WAX'};
            const variable = await client.createFullSale({...base, listing_symbol: 'USD', listing_price: 1}, {template_id, schema_name});
            await client.createFullSale({...base, listing_symbol: 'WAX', listing_price: 10}, {template_id, schema_name});
            await client.refreshSalesFilters();
            // Materialize the indexed winner before the oracle changes. The floor
            // must still be converted at read time with an empty event queue.
            await client.query('SELECT update_atomicmarket_template_listings(1000)');
            await client.query("UPDATE delphioracle_pairs SET median = 12 WHERE contract = 'dotest' AND delphi_pair_name = 'usdwax'");
            const ctx = getTestContext(client);
            const filters = {symbol: 'WAX', template_id};
            const sales = await getSalesV2Action({...filters, state: String(SaleApiState.LISTED), sort: 'price', order: 'asc'}, ctx);
            expect(sales[0].sale_id).to.equal(variable.sale_id);
            expect(sales[0].price.amount).to.equal('12');
            const depth = await getTemplateDepthAction({symbol: 'WAX'}, getTestContext(client, {template_id}));
            expect(depth.asks.levels.map(level => level.price)).to.deep.equal(['10', '12']);
            const page = await getTemplateStatsAction({...filters, include_listings: 'true'}, ctx);
            expect(page.results[0].listing_count).to.equal('2');
            expect(page.results[0].lowest_listing_price).to.deep.equal(sales[0].price);
            const bulk = {symbol: 'WAX', sort: 'price', include_listings: 'true', hide_unlisted_templates: 'true'};
            expect(await getTemplateStatsAction({...bulk, min_price: '0.00000012'}, ctx)).to.deep.equal(page);
            expect((await getTemplateStatsAction({...bulk, max_price: '0.00000011'}, ctx)).results).to.be.empty;
            expect((await getTemplateStatsAction({...filters, max_price: '0.00000011'}, ctx)).results).to.be.empty;
            expect((await getTemplateStatsAction({...filters, min_price: 0.00000012}, ctx)).results).to.have.length(1);
        });

        txit('matches scoped floors and counts across bundled listings, ties and missing indexed prices', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'WAX', token_precision: 0});
            const first = await client.createTemplate();
            const second = await client.createTemplate({collection_name: first.collection_name});
            const base = {collection_name: first.collection_name, listing_symbol: 'WAX', settlement_symbol: 'WAX'};
            const asset = {template_id: first.template_id, schema_name: first.schema_name};
            const missing = await client.createFullSale({...base, listing_price: 1}, asset);
            const bundle = await client.createFullSale({...base, listing_price: 8}, asset);
            const extra = await client.createAsset({
                collection_name: first.collection_name, template_id: second.template_id, schema_name: second.schema_name
            });
            await client.createOfferAsset({offer_id: bundle.offer_id, asset_id: extra.asset_id, index: 2});
            const tied = await client.createFullSale({...base, listing_price: 4}, asset);
            await client.refreshSalesFilters();
            await client.query(`
                UPDATE atomicmarket_sales_filters SET price = CASE WHEN sale_id = $1 THEN NULL ELSE 8 END
                WHERE market_contract = 'amtest' AND sale_id IN ($1, $2)
            `, [missing.sale_id, tied.sale_id]);

            const ctx = getTestContext(client);
            for (const sort of ['price', 'listing_count']) {
                for (const order of ['asc', 'desc']) {
                    const params = {symbol: 'WAX', sort, order, include_listings: 'true', hide_unlisted_templates: 'true'};
                    const broad = await getTemplateStatsAction(params, ctx);
                    const scoped = await getTemplateStatsAction({...params, collection_name: first.collection_name, lower_bound: '1'}, ctx);
                    expect(broad).to.deep.equal(scoped);
                    expect(broad.results.map((row: any) => row.lowest_listing_price.amount)).to.deep.equal(['8', '8']);
                    const counts = sort === 'listing_count' && order === 'asc' ? ['1', '3'] : ['3', '1'];
                    expect(broad.results.map((row: any) => row.listing_count)).to.deep.equal(counts);
                }
            }
        });

        txit('lets the planner estimate the live listings of a broad listing search', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'TOKEN1'});
            const {template_id, collection_name} = await client.createTemplate();
            const listed = 2000;
            // A tenth of the listings has an offer that is no longer valid, and one offer is missing.
            await client.query(`
                INSERT INTO atomicassets_offers (contract, offer_id, sender, recipient, memo, state,
                    updated_at_time, updated_at_block, created_at_time, created_at_block)
                SELECT 'aatest', id, 'seller', 'amtest', 'sale', CASE WHEN id % 10 = 0 THEN $2::smallint ELSE $3::smallint END, 1, 1, 1, 1
                FROM generate_series(2, $1::int) id
            `, [listed, OfferState.INVALID, OfferState.PENDING]);
            await client.query(`
                INSERT INTO atomicmarket_sales (market_contract, sale_id, seller, listing_price, listing_symbol, settlement_symbol,
                    assets_contract, offer_id, maker_marketplace, collection_name, collection_fee, state,
                    updated_at_time, updated_at_block, created_at_time, created_at_block)
                SELECT 'amtest', id, 'seller', id, 'TOKEN1', 'TOKEN1', 'aatest', id, '', $3, 0, $2, 1, 1, 1, 1
                FROM generate_series(1, $1::int) id
            `, [listed, SaleApiState.LISTED, collection_name]);
            await client.query(`
                INSERT INTO atomicmarket_sales_filters (market_contract, assets_contract, sale_id, offer_id, price, asset_count,
                    settlement_symbol, sale_state, filter, created_at_block, updated_at_time, created_at_time)
                SELECT 'amtest', 'aatest', id, id, id, 1, 'TOKEN1', $2, ARRAY['t' || $3::text], 1, 1, 1
                FROM generate_series(1, $1::int) id
            `, [listed, SaleApiState.LISTED, template_id]);
            await client.query('ANALYZE atomicassets_offers, atomicmarket_sales, atomicmarket_sales_filters');

            const estimates: number[] = [];
            const listingRanks: string[] = [];
            const db = {
                fetchOne: client.fetchOne.bind(client),
                query: async (text: string, values?: any[]): Promise<any> => {
                    if (text.includes('atomicmarket_template_listings_live')) listingRanks.push(text);
                    if (text.includes('unnest(listing.filter)')) {
                        const plan = await client.query('EXPLAIN (FORMAT JSON) ' + text, values);
                        const nodes = [plan.rows[0]['QUERY PLAN'][0].Plan];
                        for (const node of nodes) {
                            // The node that expands the filter tokens reads every live listing.
                            if (node['Node Type'] === 'ProjectSet') estimates.push(node.Plans[0]['Plan Rows']);
                            nodes.push(...(node.Plans || []));
                        }
                    }
                    return client.query(text, values);
                }
            };
            const live = 1799;
            for (const params of [
                {min_listing_count: '1'},
                {sort: 'price', order: 'asc', hide_unlisted_templates: 'true'},
                {sort: 'listing_count', order: 'desc', hide_unlisted_templates: 'true'},
                {include_listings: 'true', hide_unlisted_templates: 'true'}
            ]) {
                const {results} = await getTemplateStatsAction({symbol: 'TOKEN1', include_listings: 'true', ...params}, getTestContext(db));
                expect(results).to.have.length(1);
                expect(results[0].listing_count).to.equal(String(live));
                expect(results[0].lowest_listing_price.amount).to.equal('2');
            }
            expect(estimates).to.have.length(2);
            expect(listingRanks).to.have.length(2);
            for (const sql of listingRanks) {
                expect(sql).not.to.include('unnest(listing.filter)');
                // Both expensive lookups must be downstream of the page limit.
                expect(sql).to.match(/LIMIT \$\d+[\s\S]+FROM atomicmarket_sales_master/);
                expect(sql).to.match(/LIMIT \$\d+[\s\S]+FROM atomicmarket_stats_prices_master/);
            }
            for (const rows of estimates) expect(rows).to.be.within(live / 2, live * 2);
        });

        txit('keeps listing eligibility and the summary in one snapshot when a sale closes', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'TOKEN1'});
            const template = await client.createTemplate();
            const sale = await client.createFullSale({
                collection_name: template.collection_name, listing_symbol: 'TOKEN1',
                settlement_symbol: 'TOKEN1', listing_price: 42
            }, {template_id: template.template_id, schema_name: template.schema_name});
            await client.refreshSalesFilters();
            let closed = false;
            const db = {
                fetchOne: client.fetchOne.bind(client),
                query: async (text: string, values?: any[]): Promise<any> => {
                    const rows = await client.query(text, values);
                    if (text.includes('atomicmarket_stats_prices_master')) {
                        await client.query('UPDATE atomicmarket_sales SET state = $1 WHERE market_contract = $2 AND sale_id = $3',
                            [SaleApiState.SOLD, 'amtest', sale.sale_id]);
                        closed = true;
                    }
                    return rows;
                }
            };
            const filters = {
                symbol: 'TOKEN1', hide_unlisted_templates: 'true', include_listings: 'true',
                lower_bound: template.template_id, upper_bound: String(Number(template.template_id) + 1)
            };
            const page = await getTemplateStatsAction(filters, getTestContext(db));
            expect(closed).to.equal(true);
            expect(page.results).to.have.length(1);
            expect(page.results[0].listing_count).to.equal('1');
            expect(page.results[0].lowest_listing_price.amount).to.equal('42');
            const next = await getTemplateStatsAction(filters, getTestContext(client));
            expect(next.results).to.have.length(0);
        });

        txit('rechecks stale sale and offer states and paginates eligible templates deterministically', async () => {
            await client.createContractReader();
            await client.createToken({token_symbol: 'TOKEN1'});
            const templates = [];
            const sales = [];
            for (let i = 0; i < 4; i++) {
                const template = await client.createTemplate();
                templates.push(template);
                sales.push(await client.createFullSale({
                    collection_name: template.collection_name,
                    listing_symbol: 'TOKEN1', settlement_symbol: 'TOKEN1', listing_price: 10
                }, {template_id: template.template_id}));
            }
            await client.refreshSalesFilters();
            // Leave the indexed LISTED rows stale, as can happen before the filter queue drains.
            await client.query('UPDATE atomicmarket_sales SET state = $1 WHERE market_contract = $2 AND sale_id = $3',
                [SaleApiState.SOLD, 'amtest', sales[0].sale_id]);
            await client.query('UPDATE atomicassets_offers SET state = $1 WHERE contract = $2 AND offer_id = $3',
                [OfferState.ACCEPTED, 'aatest', sales[1].offer_id]);
            const context = getTestContext(client);
            const params = {symbol: 'TOKEN1', include_listings: 'true', after: '9999999999999'};
            const all = await getTemplateStatsAction(params, context);
            for (const template of templates.slice(0, 2)) {
                expect(all.results.find((row: any) => row.template.template_id === template.template_id))
                    .to.include({listing_count: '0', lowest_listing_price: null});
            }
            for (let page = 1; page <= 2; page++) {
                const result = await getTemplateStatsAction({
                    ...params, hide_unlisted_templates: 'true', limit: '1', page: String(page)
                }, context);
                expect(result.results).to.have.length(1);
                expect(result.results[0].template.template_id).to.equal(templates[page + 1].template_id);
                expect(result.results[0].listing_count).to.equal('1');
            }
        });

        txit('gets the templates sales and volume', async () => {
            await client.createContractReader();

            await client.createToken({token_symbol: 'TOKEN1'});
            const {template_id} = await client.createTemplate();
            const {template_id: templateId2} = await client.createTemplate();

            const context = getTestContext(client);

            await client.createFullSale({
                final_price: 1,
                listing_price: 1, listing_symbol: 'TOKEN1',
                settlement_symbol: 'TOKEN1', state: SaleApiState.SOLD,
                taker_marketplace: 'X',
            }, {template_id});

            await client.createFullSale({
                final_price: 1,
                listing_price: 1,
                listing_symbol: 'TOKEN1',
                settlement_symbol: 'TOKEN1',
                state: SaleApiState.SOLD,
                taker_marketplace: 'X',
            }, {template_id});

            await client.refreshStatsMarket();

            const response = await getTemplateStatsAction({symbol: 'TOKEN1'}, context);

            expect(response.results.length).to.equal(2);
            expect(response.results.find((r: any) => r.template.template_id === template_id)).to.deep.contains({
                volume: '2',
                sales: '2'
            });

            expect(response.results.find((r: any) => r.template.template_id === templateId2)).to.deep.contains({
                volume: '0',
                sales: '0'
            });
        });

        describe('with template_id filter', () => {
            txit('gets the templates sales and volume even if they dont have sales', async () => {
                await client.createContractReader();

                await client.createToken({token_symbol: 'TOKEN1'});
                const context = getTestContext(client);
                // Included
                const {template_id} = await client.createTemplate();
                // Not included
                await client.createTemplate();

                await client.refreshStatsMarket();

                const response = await getTemplateStatsAction({symbol: 'TOKEN1', template_id: template_id}, context);

                expect(response.results.length).to.equal(1);
                expect(response.results[0]).to.deep.includes({
                    volume: '0', sales: '0',
                });
                expect(response.results[0].template.template_id).to.equal(template_id);
            });
        });

        describe('with schema_name filter', () => {
            txit('gets the templates sales and volume even if they dont have sales', async () => {
                await client.createContractReader();

                await client.createToken({token_symbol: 'TOKEN1'});
                const context = getTestContext(client);
                // Included
                const {schema_name, collection_name} = await client.createSchema();
                const {template_id} = await client.createTemplate({schema_name, collection_name});
                // Not included
                await client.createTemplate();

                await client.refreshStatsMarket();

                const response = await getTemplateStatsAction({symbol: 'TOKEN1', schema_name}, context);

                expect(response.results.length).to.equal(1);
                expect(response.results[0]).to.deep.includes({
                    volume: '0', sales: '0',
                });
                expect(response.results[0].template.template_id).to.equal(template_id);
            });
        });

        describe('with collection_name filter', () => {
            txit('gets the templates sales and volume even if they dont have sales', async () => {
                await client.createContractReader();

                await client.createToken({token_symbol: 'TOKEN1'});
                const context = getTestContext(client);
                // Included
                const {collection_name} = await client.createCollection();
                await client.createTemplate({collection_name});
                // Not included
                await client.createTemplate();

                await client.refreshStatsMarket();

                const response = await getTemplateStatsAction({symbol: 'TOKEN1', collection_name}, context);

                expect(response.results.length).to.equal(1);
                expect(response.results[0]).to.deep.contains({
                    volume: '0', sales: '0',
                });
                expect(response.results[0].template.collection.collection_name).to.equal(collection_name);
            });
        });

        describe('with search filter', () => {
            txit('gets the templates sales and volume even if they dont have sales', async () => {
                await client.createContractReader();

                await client.createToken({token_symbol: 'TOKEN1'});
                const context = getTestContext(client);
                // Included
                const {template_id} = await client.createTemplate({immutable_data: {name: 'test'}});
                // Not included
                await client.createTemplate();

                await client.refreshStatsMarket();

                const response = await getTemplateStatsAction({symbol: 'TOKEN1', search: 'test'}, context);

                expect(response.results.length).to.equal(1);
                expect(response.results[0]).to.deep.contains({
                    volume: '0', sales: '0',
                });
                expect(response.results[0].template.template_id).to.equal(template_id);
            });
        });

        describe('with deleted templates', () => {
            txit('leaves deleted templates out by default', async () => {
                await client.createContractReader();

                await client.createToken({token_symbol: 'TOKEN1'});
                const {template_id} = await client.createTemplate();
                await client.createTemplate({deleted_at_block: 2, deleted_at_time: 2});

                const context = getTestContext(client);

                await client.refreshStatsMarket();

                const response = await getTemplateStatsAction({symbol: 'TOKEN1'}, context);

                expect(response.results.length).to.equal(1);
                expect(response.results[0].template.template_id).to.equal(template_id);
            });

            txit('returns deleted templates with include_deleted', async () => {
                await client.createContractReader();

                await client.createToken({token_symbol: 'TOKEN1'});
                const {template_id} = await client.createTemplate();
                const {template_id: deletedTemplateId} = await client.createTemplate({
                    deleted_at_block: 2,
                    deleted_at_time: 2,
                });

                const context = getTestContext(client);

                await client.refreshStatsMarket();

                const response = await getTemplateStatsAction({symbol: 'TOKEN1', include_deleted: 'true'}, context);

                expect(response.results.map((r: any) => r.template.template_id)).to.have.members([
                    template_id,
                    deletedTemplateId,
                ]);
            });
        });

        describe('with time after and before filter', () => {
            txit('gets the templates sales and volume even if they dont have sales in the period defined', async () => {
                await client.createContractReader();

                await client.createToken({token_symbol: 'TOKEN1'});
                // Included
                const {template_id} = await client.createTemplate();
                // Not included
                const {template_id: template_id2} = await client.createTemplate();

                const now = Date.now();

                const context = getTestContext(client);

                // Included
                await client.createFullSale({
                    final_price: 1,
                    listing_price: 1, listing_symbol: 'TOKEN1',
                    settlement_symbol: 'TOKEN1', state: SaleApiState.SOLD,
                    updated_at_time: now,
                    taker_marketplace: 'X',
                }, {template_id});

                // Not included
                await client.createFullSale({
                    final_price: 1,
                    listing_price: 1,
                    listing_symbol: 'TOKEN1',
                    settlement_symbol: 'TOKEN1',
                    state: SaleApiState.SOLD,
                    updated_at_time: now - 20,
                    taker_marketplace: 'X',
                }, {template_id: template_id2});

                // Not included
                await client.createFullSale({
                    final_price: 1,
                    listing_price: 1,
                    listing_symbol: 'TOKEN1',
                    settlement_symbol: 'TOKEN1',
                    state: SaleApiState.SOLD,
                    updated_at_time: now + 20,
                    taker_marketplace: 'X',
                }, {template_id: template_id2});

                await client.refreshStatsMarket();

                const response = await getTemplateStatsAction({
                    symbol: 'TOKEN1',
                    before: (now + 10).toString(),
                    after: (now - 10).toString()
                }, context);

                expect(response.results.length).to.equal(2);
                const t1Result = response.results.find((t: { template: { template_id: string} }) => t.template.template_id === template_id);
                const t2Result = response.results.find((t: { template: { template_id: string} }) => t.template.template_id === template_id2);

                expect(t1Result).to.deep.contains({
                    volume: '1', sales: '1',
                });

                expect(t2Result).to.deep.contains({
                    volume: '0', sales: '0',
                });
            });
        });
    });

    afterAll(async () => await client.end());
});
