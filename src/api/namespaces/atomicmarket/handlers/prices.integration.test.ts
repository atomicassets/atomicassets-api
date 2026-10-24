import { afterAll, describe, expect } from 'vitest';
import {initAtomicMarketTest} from '../test';
import {getPricesSalesDaysAction, getUsersInventoryPrices} from './prices';
import {getTestContext} from '../../../../utils/test';

const {client, txit} = initAtomicMarketTest();

describe('AtomicMarket Prices API', () => {

    describe('daily sales prices', () => {
        const day = 86_400_000;
        const token = {token_symbol: 'TEST', token_precision: 8, token_contract: 'tctest'};

        async function seedSales(): Promise<void> {
            await client.createToken({token_symbol: 'ALT', token_contract: 'another', token_precision: 2});
            await client.createToken({market_contract: 'another', token_symbol: 'TEST', token_precision: 1});
            await client.query(`
                INSERT INTO atomicmarket_stats_markets
                    (listing_id, market_contract, symbol, price, time, asset_id, template_id,
                     collection_name, schema_name, listing_type, buyer, seller, assets_contract)
                SELECT id, market, symbol, price, time, asset, template, collection, schema, 'sale', 'buyer', 'seller', 'aatest'
                FROM (VALUES
                    (1, 'amtest',  'TEST',   3,        10, 10,    1, 'cards', 'rare'),
                    (2, 'amtest',  'TEST',   8,        11, 11, NULL, 'cards', 'rare'),
                    (3, 'amtest',  'TEST',  18,  86400000, 12,    1, 'cards', 'rare'),
                    (4, 'amtest',  'TEST',  40,  86400001, 10,    1, 'cards', 'rare'),
                    (5, 'amtest',  'TEST', 100,        10, 10,    1, 'other', 'rare'),
                    (6, 'amtest',  'TEST', 100,        10, 10,    1, 'cards', 'other'),
                    (7, 'amtest',  'TEST', 100,        10, 10,    2, 'cards', 'rare'),
                    (8, 'amtest',  'TEST', 100,        10, 19,    1, 'cards', 'rare'),
                    (9, 'amtest',  'TEST', 100,        10, NULL,  1, 'cards', 'rare'),
                    (10, 'amtest', 'ALT',    2, 172800000, 10,    1, 'cards', 'rare'),
                    (11, 'amtest', 'NONE', 100,        10, 10,    1, 'cards', 'rare'),
                    (12, 'another','TEST', 100,        10, 10,    1, 'cards', 'rare'),
                    (13, 'amtest', 'TEST', 100,         9, 10,    1, 'cards', 'rare')
                ) AS sales(id, market, symbol, price, time, asset, template, collection, schema)
            `);
        }

        const filters = {collection_name: 'cards', schema_name: 'rare', template_id: '1,null', asset_id: '10,11,12', after: '10'};

        txit('keeps the sale filters, inclusive bounds, discrete median and newest day first', async () => {
            await seedSales();
            const rows = await getPricesSalesDaysAction({...filters, symbol: 'TEST', before: String(day)}, getTestContext(client));
            expect(rows).to.deep.equal([
                {...token, time: day * 1.5, median: '18', average: '18', volume: '18', sales: '1'},
                {...token, time: day / 2, median: '3', average: '6', volume: '11', sales: '2'}
            ]);
        });

        txit('matches the unbounded multi-symbol query and omits prices without a matching token', async () => {
            await seedSales();
            const ctx = getTestContext(client);
            const collection = {collection_name: 'cards'};
            const all = await getPricesSalesDaysAction(collection, ctx);
            expect(all.map(row => row.token_symbol)).to.deep.equal(['ALT', 'TEST', 'TEST']);
            expect(await getPricesSalesDaysAction({...collection, symbol: 'TEST,ALT'}, ctx)).to.deep.equal(all);
            expect(await getPricesSalesDaysAction({...collection, symbol: 'TEST'}, ctx)).to.deep.equal(all.slice(1));
            expect(await getPricesSalesDaysAction({...collection, symbol: 'NONE'}, ctx)).to.deep.equal([]);
        });

        txit('keeps token metadata out of the single-symbol daily aggregate', async () => {
            await seedSales();
            const aggregates: string[][] = [];
            const db = {
                fetchOne: client.fetchOne.bind(client),
                query: async (text: string, values?: any[]): Promise<any> => {
                    const plan = await client.query('EXPLAIN (VERBOSE, FORMAT JSON) ' + text, values);
                    const nodes = [plan.rows[0]['QUERY PLAN'][0].Plan];
                    for (const node of nodes) {
                        if (node['Node Type'] === 'Aggregate') aggregates.push(node.Output);
                        nodes.push(...(node.Plans || []));
                    }
                    return client.query(text, values);
                }
            };
            const rows = await getPricesSalesDaysAction({collection_name: 'cards', symbol: 'TEST'}, getTestContext(db));
            expect(rows).to.have.length(2);
            expect(aggregates).to.have.length(1);
            expect(aggregates[0].join(' ')).to.include('price').and.not.include('token_');
        });
    });

    describe('get prices for user inventory', () => {
        txit('no data', async () => {
            const response = await getUsersInventoryPrices({}, {
                coreArgs: {
                    atomicassets_account: 'account1234',
                    atomicmarket_account: 'account1234',
                    connected_reader: '',
                    delphioracle_account: '',
                },
                pathParams: {
                    account: 'account1234',
                },
                db: getTestContext(client).db,
            });
            expect(response.collections).to.deep.equal([]);
        });

        txit('has data', async () => {
            await client.createContractReader();

            const account = 'account1234';
            const token = await client.createToken({token_symbol: 'SYM'});
            const token2 = await client.createToken({token_symbol: 'WAX'});
            const template1 = await client.createTemplate();
            const template2 = await client.createTemplate();
            const template3 = await client.createTemplate();
            const template4 = await client.createTemplate({collection_name: template1.collection_name});

            const asset1 = await client.createAsset({
                owner: account,
                collection_name: template1.collection_name,
                template_id: template1.template_id,
            });
            const asset2 = await client.createAsset({
                owner: account,
                collection_name: template1.collection_name,
                template_id: template1.template_id
            });
            const asset3 = await client.createAsset({
                owner: account,
                collection_name: template2.collection_name,
                template_id: template2.template_id
            });
            const asset4 = await client.createAsset({
                owner: 'another123',
                collection_name: template2.collection_name,
                template_id: template2.template_id
            });
            const asset5 = await client.createAsset({
                owner: 'another123',
                collection_name: template3.collection_name,
                template_id: template3.template_id
            });
            const asset6 = await client.createAsset({
                owner: account,
                collection_name: template4.collection_name,
                template_id: template4.template_id,
            });


            //make price
            //collection1, token1, template user owns
            const buyOffer1 = await client.createBuyOffer({
                assets_contract: asset1.contract,
                state: 3,
                token_symbol: token.token_symbol,
                price: 10,
                collection_name: template1.collection_name,
            });
            await client.createBuyOfferAssets({
                assets_contract: buyOffer1.assets_contract,
                buyoffer_id: buyOffer1.buyoffer_id,
                asset_id: asset1.asset_id
            });
            //collection1, token1, template user owns
            const buyOffer2 = await client.createBuyOffer({
                assets_contract: asset2.contract,
                state: 3,
                token_symbol: token.token_symbol,
                price: 20,
                collection_name: template1.collection_name,
            });
            await client.createBuyOfferAssets({
                assets_contract: buyOffer2.assets_contract,
                buyoffer_id: buyOffer2.buyoffer_id,
                asset_id: asset2.asset_id
            });
            //collection2, token1, template user owns
            const buyOffer3 = await client.createBuyOffer({
                assets_contract: asset3.contract,
                state: 3,
                token_symbol: token.token_symbol,
                price: 8,
                collection_name: template2.collection_name,
            });
            await client.createBuyOfferAssets({
                assets_contract: buyOffer3.assets_contract,
                buyoffer_id: buyOffer3.buyoffer_id,
                asset_id: asset3.asset_id
            });
            //collection2, token1, template user owns though user doesn't own this asset
            const buyOffer4 = await client.createBuyOffer({
                assets_contract: asset4.contract,
                state: 3,
                token_symbol: token.token_symbol,
                price: 12,
                collection_name: template2.collection_name,
            });
            await client.createBuyOfferAssets({
                assets_contract: buyOffer4.assets_contract,
                buyoffer_id: buyOffer4.buyoffer_id,
                asset_id: asset4.asset_id
            });
            //collection2, token1, template user doesn't own (should not be in response)
            const buyOffer5 = await client.createBuyOffer({
                assets_contract: asset5.contract,
                state: 3,
                token_symbol: token.token_symbol,
                price: 100,
                collection_name: template3.collection_name,
            });
            await client.createBuyOfferAssets({
                assets_contract: buyOffer5.assets_contract,
                buyoffer_id: buyOffer5.buyoffer_id,
                asset_id: asset5.asset_id
            });
            //collection1, token2, template user owns
            const buyOffer6 = await client.createBuyOffer({
                assets_contract: asset6.contract,
                state: 3,
                token_symbol: token2.token_symbol,
                price: 16,
                collection_name: template4.collection_name,
            });
            await client.createBuyOfferAssets({
                assets_contract: buyOffer6.assets_contract,
                buyoffer_id: buyOffer6.buyoffer_id,
                asset_id: asset6.asset_id
            });
            await client.refreshTemplatePrices();

            const response = await getUsersInventoryPrices({}, getTestContext(client, {account}));

            expect(response.collections.find((i: any) => i.collection.collection_name === asset3.collection_name).prices.length).to.be.equal(1);
            expect(response.collections.find((i: any) => i.collection.collection_name === asset3.collection_name).prices[0]).to.deep.contain({
                median: '8',
                average: '10',
                min: '8',
                max: '12'
            });
            expect(response.collections.find((i: any) => i.collection.collection_name === asset1.collection_name).prices.length).to.be.equal(2);
            expect(response.collections.find((i: any) => i.collection.collection_name === asset1.collection_name).prices.find((x) => x.token_symbol === token.token_symbol)).to.deep.contain({
                median: '20',
                average: '30',
                min: '20',
                max: '40',
            });
            expect(response.collections.find((i: any) => i.collection.collection_name === asset6.collection_name).prices.find((x) => x.token_symbol === token2.token_symbol)).to.deep.contain({
                median: '16',
                average: '16',
                min: '16',
                max: '16',
            });
        });
    });

    afterAll(async () => await client.end());
});
