import { afterAll, describe, expect } from 'vitest';
import {initAtomicMarketTest} from '../test';
import {RequestValues} from '../../utils';
import {getTestContext} from '../../../../utils/test';
import {getBuyOfferAction, getBuyOffersAction, getBuyOffersCountAction} from './buyoffers';
import {createMintAsset, defineEffectiveMintSuite, storedTemplateRange} from '../effective-mint-suite';
import {ApiError} from '../../../error';

// TODO add more tests
describe('buy offer handler', () => {
    const {client, txit} = initAtomicMarketTest();

    async function getBuyOffersIds(values: RequestValues): Promise<Array<number>> {
        const testContext = getTestContext(client);

        const result = await getBuyOffersAction(values, testContext);

        return result.map((s: any) => s.buyoffer_id);
    }

    describe('getBuyOffers', () => {
        txit('counts only single assets with max_assets=1 and keeps bundles in the full list', async () => {
            const single = await client.createBuyOffer({state: 0});
            const bundle = await client.createBuyOffer({state: 0});
            for (const [offer, index] of [[single, 1], [bundle, 1], [bundle, 2]] as const) {
                const asset = await client.createAsset({owner: 'seller'});
                await client.createBuyOfferAssets({asset_id: asset.asset_id, buyoffer_id: offer.buyoffer_id, index});
            }

            const ctx = getTestContext(client);
            const pending = {state: '0', seller: 'seller'};
            expect(Number(await getBuyOffersCountAction(pending, ctx))).to.equal(2);
            expect(Number(await getBuyOffersCountAction({...pending, max_assets: '1'}, ctx))).to.equal(1);
            expect(await getBuyOffersIds({...pending, state: '0,4'})).to.have.members([single.buyoffer_id, bundle.buyoffer_id]);
        });

        txit('keeps a burned asset offer in the invalid list and out of the pending count', async () => {
            const offer = await client.createBuyOffer({state: 0});
            const asset = await client.createAsset({owner: null});
            await client.createBuyOfferAssets({asset_id: asset.asset_id, buyoffer_id: offer.buyoffer_id});

            const ctx = getTestContext(client);
            expect(Number(await getBuyOffersCountAction({state: '0', seller: 'seller'}, ctx))).to.equal(0);
            expect(await getBuyOffersIds({state: '4'})).to.deep.equal([offer.buyoffer_id]);
            expect(await getBuyOffersIds({state: '0,4'})).to.deep.equal([offer.buyoffer_id]);
        });

        // The listing's own copy of the name sort expression carries the four
        // layers formatAsset merges, so an asset named only through its
        // template's mutable data orders on that name.
        txit('orders by asset name from the template mutable data', async () => {
            const buyOffer1 = await client.createBuyOffer();
            const buyOffer2 = await client.createBuyOffer();

            const asset1 = await client.createAsset({
                template_id: (await client.createTemplate({
                    mutable_data: {name: 'A'}
                })).template_id,
            });
            await client.createBuyOfferAssets({
                asset_id: asset1.asset_id,
                buyoffer_id: buyOffer1.buyoffer_id,
            });

            const asset2 = await client.createAsset({
                template_id: (await client.createTemplate({
                    immutable_data: {name: 'Z'}
                })).template_id,
            });
            await client.createBuyOfferAssets({
                asset_id: asset2.asset_id,
                buyoffer_id: buyOffer2.buyoffer_id,
            });

            expect(await getBuyOffersIds({sort: 'name', order: 'asc'}))
                .to.deep.equal([buyOffer1.buyoffer_id, buyOffer2.buyoffer_id]);
        });

        txit('orders by asset name', async () => {

            const buyOffer1 = await client.createBuyOffer();
            const buyOffer2 = await client.createBuyOffer();
            const buyOffer3 = await client.createBuyOffer();

            const asset1 = await client.createAsset({
                mutable_data: {name: 'Z'},
            });
            await client.createBuyOfferAssets({
                asset_id: asset1.asset_id,
                buyoffer_id: buyOffer1.buyoffer_id,
            });

            const asset2 = await client.createAsset({
                immutable_data: {name: 'A'},
            });
            await client.createBuyOfferAssets({
                asset_id: asset2.asset_id,
                buyoffer_id: buyOffer2.buyoffer_id,
            });

            const asset3 = await client.createAsset({
                template_id: (await client.createTemplate({
                    immutable_data: {name: 'H'}
                })).template_id,
            });
            await client.createBuyOfferAssets({
                asset_id: asset3.asset_id,
                buyoffer_id: buyOffer3.buyoffer_id,
            });

            expect(await getBuyOffersIds({sort: 'name', order: 'asc'}))
                .to.deep.equal([buyOffer2.buyoffer_id, buyOffer3.buyoffer_id, buyOffer1.buyoffer_id]);
        });

        txit('rejects the ending sort, which buyoffers have no column for', async () => {
            let err;
            try {
                await getBuyOffersAction({sort: 'ending'}, getTestContext(client));
            } catch (e) {
                err = e;
            }

            expect(err).to.be.instanceof(ApiError);
            expect((err as any).message).to.equal('Invalid value for parameter sort');
        });

        describe('sort hint', () => {
            // Buyoffer filters are btree-checkable equalities, so Postgres streams the
            // ordered price index under an Incremental Sort and stops once the limit is
            // filled. An arithmetic hint on the ORDER BY would discard that plan for a full
            // scan plus top-N sort, so its absence is pinned here rather than left to
            // inference. `seller` is the filter the listing-filter heuristic keyed on, so a
            // restore of that heuristic in particular is caught. The opposite case lives in
            // sales2: a lossy GIN containment has no ordered index that satisfies it, and
            // there the hint is correct.
            function captureContext(): { ctx: any, queries: string[] } {
                const queries: string[] = [];
                const db = {
                    query: async (text: string, values?: any[]): Promise<any> => {
                        queries.push(text);
                        return client.query(text, values);
                    },
                };
                return {ctx: getTestContext(db as any), queries};
            }

            txit('leaves a price sort with a seller filter unhinted', async () => {
                const {seller} = await client.createBuyOffer();

                const {ctx, queries} = captureContext();
                await getBuyOffersAction({sort: 'price', seller}, ctx);

                const listing = queries.find(q =>
                    q.includes('FROM atomicmarket_buyoffers listing') && q.includes('ORDER BY listing.')) ?? '';

                expect(listing).to.include('ORDER BY listing.price');
                expect(listing).to.not.include('+ 0');
                expect(listing).to.not.include('+ 1');
            });
        });

    });

    describe('current_collection_fee (live-fee enrichment)', () => {
        txit('exposes current_collection_fee equal to the collection market_fee', async () => {
            const {collection_name} = await client.createCollection({market_fee: 0.07});
            const {buyoffer_id} = await client.createBuyOffer({collection_name});

            const result = await getBuyOfferAction({}, getTestContext(client, {buyoffer_id}));

            expect(result.current_collection_fee).to.equal(0.07);
        });

        txit('reflects live collection market_fee changes while the listing snapshot (collection.market_fee) stays fixed', async () => {
            const {collection_name} = await client.createCollection({market_fee: 0.05});
            const {buyoffer_id} = await client.createBuyOffer({collection_name, collection_fee: 0.05});

            await client.query(
                'UPDATE atomicassets_collections SET market_fee = $1 WHERE collection_name = $2',
                [0.09, collection_name]
            );

            const result = await getBuyOfferAction({}, getTestContext(client, {buyoffer_id}));

            expect(result.current_collection_fee).to.equal(0.09);
            expect(result.collection.market_fee).to.equal(0.05);
        });
    });

    defineEffectiveMintSuite({
        canOverrideStoredRange: true,
        client,
        txit,
        makeListing: async (collectionName, assets, templateMint) => {
            const listing = await client.createBuyOffer({
                collection_name: collectionName,
                template_mint: templateMint === undefined
                    ? storedTemplateRange(assets)
                    : (templateMint === null ? null : `[${templateMint},${templateMint}]`),
            });
            for (const [i, spec] of assets.entries()) {
                const asset_id = await createMintAsset(client, collectionName, spec);
                await client.createBuyOfferAssets({buyoffer_id: listing.buyoffer_id, asset_id, index: i + 1});
            }

            return listing.buyoffer_id;
        },
        query: async (values) => await getBuyOffersIds(values),
        count: async (values) => Number(await getBuyOffersCountAction({...values}, getTestContext(client))),
    });

    afterAll(async () => {
        await client.end();
    });
});
