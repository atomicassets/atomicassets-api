import {buildAssetFilter, hasAssetFilter, hasDataFilters} from '../atomicassets/utils';
import {AuctionApiState, BuyofferApiState, SaleApiState, TemplateBuyofferApiState} from './index';
import {AuctionState, BuyofferState, SaleState, TemplateBuyofferState} from '../../../filler/handlers/atomicmarket';
import {OfferState} from '../../../filler/handlers/atomicassets';
import QueryBuilder from '../../builder';
import {ApiError} from '../../error';
import {filterQueryArgs, FilterValues} from '../validation';

async function buildListingFilter(values: FilterValues, query: QueryBuilder, mintSource: EffectiveMintSource): Promise<void> {
    const args = await filterQueryArgs(values, {
        show_seller_contracts: {type: 'bool', default: true},
        contract_whitelist: {type: 'list[name]', default: ['']},

        seller_blacklist: {type: 'list[name]'},
        buyer_blacklist: {type: 'list[name]'},

        maker_marketplace: {type: 'string', min: 1, max: 12},
        taker_marketplace: {type: 'string', min: 1, max: 12},
        marketplace: {type: 'string', min: 1, max: 12},

        account: {type: 'list[name]'},
        seller: {type: 'list[name]'},
        buyer: {type: 'list[name]'},

        collection_name: {type: 'list[name]'},
    });

    if (args.account.length) {
        const varName = query.addVariable(args.account);

        query.addCondition('(listing.buyer = ANY (' + varName + ') OR listing.seller = ANY (' + varName + '))');
    }

    if (args.seller.length) {
        query.equalMany('listing.seller', args.seller);
    }

    if (args.buyer.length) {
        query.equalMany('listing.buyer', args.buyer);
    }

    if (args.collection_name.length) {
        query.equalMany('listing.collection_name', args.collection_name);
    }

    if (!args.show_seller_contracts) {
        query.addCondition(
            'NOT EXISTS(' +
            'SELECT * FROM contract_codes code ' +
            'WHERE code.account = listing.seller AND code.account != ALL(' + query.addVariable(args.contract_whitelist) + ')' +
            ')'
        );
    }

    if (args.seller_blacklist.length) {
        query.notMany('listing.seller', args.seller_blacklist);
    }

    if (args.buyer_blacklist.length) {
        // TODO this excludes listings without a buyer, is that expected?
        query.notMany('listing.buyer', args.buyer_blacklist);
    }

    if (args.marketplace) {
        const varName = query.addVariable(args.marketplace.split(','));
        query.addCondition('(listing.maker_marketplace = ANY (' + varName + ') OR listing.taker_marketplace = ANY (' + varName + ')) ');
    } else {
        if (args.maker_marketplace) {
            query.equalMany('listing.maker_marketplace', args.maker_marketplace.split(','));
        }

        if (args.taker_marketplace) {
            query.equalMany('listing.taker_marketplace', args.taker_marketplace.split(','));
        }
    }

    await buildTemplateMintFilter(values, query);
    await buildEffectiveMintFilter(values, query, mintSource);
}

/** The rows of one listing's assets, with the asset as `a` and its link row as `om`. */
export type EffectiveMintSource = {
    from: string,
    where: string,
    // Scalar test that no asset of the listing has a link row with an original mint.
    unlinked: string,
};

function listingAssetsMintSource(
    table: string, contractColumn: string, where: string
): EffectiveMintSource {
    return {
        from: `${table} la ` +
            `JOIN atomicassets_assets a ON a.contract = la.${contractColumn} AND a.asset_id = la.asset_id ` +
            `LEFT JOIN atomicassets_original_mints om ON om.contract = la.${contractColumn} AND om.asset_id = la.asset_id`,
        where,
        unlinked: `(SELECT COUNT(*) FROM ${table} la ` +
            `JOIN atomicassets_original_mints om ON om.contract = la.${contractColumn} AND om.asset_id = la.asset_id ` +
            `WHERE ${where} AND om.original_mint IS NOT NULL) = 0`,
    };
}

export const OFFER_ASSETS_MINT_SOURCE = listingAssetsMintSource(
    'atomicassets_offers_assets', 'contract', 'la.contract = listing.assets_contract AND la.offer_id = listing.offer_id'
);
export const AUCTION_ASSETS_MINT_SOURCE = listingAssetsMintSource(
    'atomicmarket_auctions_assets', 'assets_contract',
    'la.market_contract = listing.market_contract AND la.auction_id = listing.auction_id'
);
export const BUYOFFER_ASSETS_MINT_SOURCE = listingAssetsMintSource(
    'atomicmarket_buyoffers_assets', 'assets_contract',
    'la.market_contract = listing.market_contract AND la.buyoffer_id = listing.buyoffer_id'
);
export const TEMPLATE_BUYOFFER_ASSETS_MINT_SOURCE = listingAssetsMintSource(
    'atomicmarket_template_buyoffers_assets', 'assets_contract',
    'la.market_contract = listing.market_contract AND la.buyoffer_id = listing.buyoffer_id'
);

// The sales filter table holds the asset ids of the listing itself.
export const SALES_FILTER_MINT_SOURCE: EffectiveMintSource = {
    from: 'atomicassets_assets a ' +
        'LEFT JOIN atomicassets_original_mints om ON om.contract = a.contract AND om.asset_id = a.asset_id',
    where: 'a.contract = listing.assets_contract AND a.asset_id = ANY(listing.asset_ids)',
    unlinked: '(SELECT COUNT(*) FROM atomicassets_original_mints om ' +
        'WHERE om.contract = listing.assets_contract AND om.asset_id = ANY(listing.asset_ids) ' +
        'AND om.original_mint IS NOT NULL) = 0',
};

const EFFECTIVE_MINT = 'COALESCE(om.original_mint, a.template_mint)';

// The sales filter query switches from the indexed array predicate to an unindexed per-row
// predicate above this many collection names, so the mint parameters stop at the same count.
export const MAX_INDEXED_COLLECTION_NAMES = 50;

async function requireMintScope(values: FilterValues): Promise<void> {
    const args = await filterQueryArgs(values, {collection_name: {type: 'list[name]'}});

    // Without a collection each listing needs its own probe of the assets and link
    // tables, which reads those tables end to end on a large chain.
    if (!args.collection_name.length) {
        throw new ApiError('The effective mint filters and sort require collection_name', 400);
    }

    if (args.collection_name.length > MAX_INDEXED_COLLECTION_NAMES) {
        throw new ApiError(
            `The effective mint filters and sort accept at most ${MAX_INDEXED_COLLECTION_NAMES} collection names`, 400
        );
    }
}

// No link with a stored range reads that range (exclusive upper bound), so cost stays flat as
// asset rows grow. No link with no range yet, or a linked listing, reads one scalar aggregate.
// An empty range has NULL bounds, which int8range reads as unbounded, so test empty first.
// The link test avoids EXISTS because the planner turns it into a slower join.
const STORED_RANGE = 'int8range(lower(listing.template_mint)::bigint, upper(listing.template_mint)::bigint)';

function readsStoredRange(source: EffectiveMintSource): string {
    return `listing.template_mint IS NOT NULL AND ${source.unlinked}`;
}

export async function buildEffectiveMintFilter(
    values: FilterValues, query: QueryBuilder, source: EffectiveMintSource
): Promise<void> {
    const args = await filterQueryArgs(values, {
        min_effective_mint: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        max_effective_mint: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
    });

    if (args.min_effective_mint === undefined && args.max_effective_mint === undefined) {
        return;
    }

    await requireMintScope(values);

    if (args.max_effective_mint !== undefined && (args.min_effective_mint ?? 0) > args.max_effective_mint) {
        throw new ApiError('Min effective mint can\'t be greater than max effective mint', 400);
    }

    const bounds = 'int8range(' +
        query.addVariable(args.min_effective_mint ?? null) + ', ' +
        query.addVariable(args.max_effective_mint ?? null) + ', \'[]\')';

    // HAVING makes a listing without any mint a NULL range, which never matches.
    query.addCondition(
        `CASE WHEN ${readsStoredRange(source)} ` +
        `THEN listing.template_mint <> 'empty' AND ${STORED_RANGE} <@ ${bounds} ` +
        `ELSE (SELECT int8range(MIN(${EFFECTIVE_MINT}), MAX(${EFFECTIVE_MINT}), '[]') ` +
        `FROM ${source.from} WHERE ${source.where} ` +
        `HAVING COUNT(${EFFECTIVE_MINT}) > 0) <@ ${bounds} END`
    );
}

/** Adds the sort's listing condition and returns the sort column. Call it before the count branch. */
export async function buildEffectiveMintSort(
    values: FilterValues, query: QueryBuilder, source: EffectiveMintSource
): Promise<string> {
    await requireMintScope(values);

    const column = `CASE WHEN ${readsStoredRange(source)} THEN lower(listing.template_mint)::bigint ` +
        `ELSE (SELECT MIN(${EFFECTIVE_MINT}) FROM ${source.from} WHERE ${source.where}) END`;
    query.addCondition(`${column} IS NOT NULL`);

    return column;
}


export async function buildTemplateMintFilter(values: FilterValues, query: QueryBuilder): Promise<void> {
    const args = await filterQueryArgs(values, {
        min_template_mint: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        max_template_mint: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER}
    });

    if (args.min_template_mint || args.max_template_mint) {
        if (args.min_template_mint) {
            query.addCondition('listing.template_mint != \'empty\'');
        }

        if (args.max_template_mint && (args.min_template_mint ?? 0) > (args.max_template_mint)) {
            throw new ApiError('Min template mint can\'t be grater than max template mint', 400);
        }

        query.addCondition(
            'listing.template_mint <@ int4range(' +
            query.addVariable(args.min_template_mint ?? null) + ', ' +
            query.addVariable(args.max_template_mint ?? null) +
            ', \'[]\')'
        );
    }
}

export async function buildSaleFilter(values: FilterValues, query: QueryBuilder): Promise<void> {
    const args = await filterQueryArgs(values, {
        state: {type: 'string', min: 1},

        max_assets: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        min_assets: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},

        symbol: {type: 'string', min: 1},
        min_price: {type: 'float', min: 0},
        max_price: {type: 'float', min: 0},

        template_blacklist: {type: 'list[id]'},
    });

    if (args.min_price || args.max_price) {
        throw new ApiError('Price filters are removed in /v1/sales, use /v2/sales', 400);
    }

    await buildListingFilter(values, query, OFFER_ASSETS_MINT_SOURCE);

    if (args.template_blacklist.length || hasAssetFilter(values, ['collection_name']) || hasDataFilters(values)) {
        const assetQuery = new QueryBuilder(
            'SELECT * FROM atomicassets_offers_assets offer_asset, ' +
            'atomicassets_assets asset LEFT JOIN atomicassets_templates "template" ON ("asset".contract = "template".contract AND "asset".template_id = "template".template_id)',
            query.buildValues()
        );

        assetQuery.join('asset', 'offer_asset', ['contract', 'asset_id']);
        assetQuery.addCondition('offer_asset.offer_id = listing.offer_id AND offer_asset.contract = listing.assets_contract');

        if (args.template_blacklist.length) {
            assetQuery.notManyOrNull('"asset"."template_id"', args.template_blacklist, true);
        }


        await buildAssetFilter(values, assetQuery, {
            assetTable: '"asset"',
            templateTable: '"template"',
            allowDataFilter: true
        });

        query.addCondition('EXISTS(' + assetQuery.buildString() + ')');
        query.setVars(assetQuery.buildValues());
    }

    if (args.max_assets) {
        query.addCondition(
            `(
                SELECT COUNT(*) FROM (
                    SELECT FROM atomicassets_offers_assets asset
                    WHERE asset.contract = listing.assets_contract AND asset.offer_id = listing.offer_id LIMIT ${args.max_assets + 1}
                ) ct        
            ) <= ${args.max_assets} `
        );
    }

    if (args.min_assets) {
        query.addCondition(
            `(
                SELECT COUNT(*) FROM (
                    SELECT FROM atomicassets_offers_assets asset
                    WHERE asset.contract = listing.assets_contract AND asset.offer_id = listing.offer_id LIMIT ${args.min_assets}
                ) ct        
            ) >= ${args.min_assets} `
        );
    }

    if (args.symbol) {
        const symbols = args.symbol.split(',');
        if (symbols.length === 1) {
            query.equal('listing.settlement_symbol', args.symbol);
        } else {
            query.equalMany('listing.settlement_symbol', symbols);
        }
    }

    if (args.state) {
        const stateFilters: string[] = [];

        if (args.state.split(',').includes(String(SaleApiState.WAITING))) {
            stateFilters.push(`(listing.state = ${SaleState.WAITING})`);
        }

        if (args.state.split(',').includes(String(SaleApiState.LISTED))) {
            stateFilters.push(`(listing.state = ${SaleState.LISTED} AND offer.state = ${OfferState.PENDING})`);
        }

        if (args.state.split(',').includes(String(SaleApiState.CANCELED))) {
            stateFilters.push(`(listing.state = ${SaleState.CANCELED})`);
        }

        if (args.state.split(',').includes(String(SaleApiState.SOLD))) {
            stateFilters.push(`(listing.state = ${SaleState.SOLD})`);
        }

        if (args.state.split(',').includes(String(SaleApiState.INVALID))) {
            stateFilters.push(`(offer.state != ${OfferState.PENDING} AND listing.state = ${SaleState.LISTED})`);
        }

        query.addCondition('(' + stateFilters.join(' OR ') + ')');
    }
}

/**
 * `dissolvesBundles` says the market contract is on a version that cancels a
 * legacy bundle listing instead of settling it, which takes an ended
 * multi-asset auction that neither side has claimed out of the derived SOLD
 * state and puts it in INVALID. A partially claimed one stays SOLD, because the
 * contract finishes it through the normal claim path. formatAuction in
 * format.ts carries the same rule, so a query by state and a formatted row
 * agree on what an ended bundle auction is.
 */
export async function buildAuctionFilter(values: FilterValues, query: QueryBuilder, dissolvesBundles: boolean = false): Promise<void> {
    const args = await filterQueryArgs(values, {
        state: {type: 'string', min: 1},

        min_assets: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        max_assets: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},

        symbol: {type: 'string', min: 1},
        min_price: {type: 'float', min: 0},
        max_price: {type: 'float', min: 0},

        participant: {type: 'name'},
        bidder: {type: 'list[name]'},

        hide_templates_by_accounts: {type: 'list[name]'},

        hide_empty_auctions: {type: 'bool'},
        template_blacklist: {type: 'list[id]'},
    });

    await buildListingFilter(values, query, AUCTION_ASSETS_MINT_SOURCE);

    if (args.hide_templates_by_accounts.length || args.template_blacklist.length || hasAssetFilter(values, ['collection_name']) || hasDataFilters(values)) {
        const assetQuery = new QueryBuilder(
            'SELECT * FROM atomicmarket_auctions_assets auction_asset, ' +
            'atomicassets_assets asset LEFT JOIN atomicassets_templates "template" ON ("asset".contract = "template".contract AND "asset".template_id = "template".template_id)',
            query.buildValues()
        );

        assetQuery.addCondition('asset.contract = auction_asset.assets_contract AND asset.asset_id = auction_asset.asset_id');
        assetQuery.join('auction_asset', 'listing', ['market_contract', 'auction_id']);

        if (args.hide_templates_by_accounts.length) {
            assetQuery.addCondition(`NOT EXISTS(
                SELECT asset_id FROM atomicassets_assets asset2 
                WHERE owner = ANY(${assetQuery.addVariable(args.hide_templates_by_accounts)}) 
                AND asset2.contract = asset.contract
                AND asset2.template_id = asset.template_id
            )`);
        }

        if (args.template_blacklist.length) {
            assetQuery.notManyOrNull('"asset"."template_id"', args.template_blacklist, true);
        }

        await buildAssetFilter(values, assetQuery, {
            assetTable: '"asset"',
            templateTable: '"template"',
            allowDataFilter: true
        });

        query.addCondition('EXISTS(' + assetQuery.buildString() + ')');
        query.setVars(assetQuery.buildValues());
    }

    if (args.participant) {
        const varName = query.addVariable(args.participant);

        query.addCondition(
            `(
                (listing.seller = ${varName} AND listing.claimed_by_seller IS FALSE and listing.state = ${AuctionState.LISTED.valueOf()} AND listing.end_time <= ${Math.floor(Date.now() / 1000)}::BIGINT)
                OR (listing.buyer = ${varName} AND listing.claimed_by_buyer IS FALSE and listing.state = ${AuctionState.LISTED.valueOf()} AND listing.end_time <= ${Math.floor(Date.now() / 1000)}::BIGINT)
                OR (listing.seller = ${varName} and listing.state = ${AuctionState.LISTED.valueOf()} AND listing.end_time > ${Math.floor(Date.now() / 1000)}::BIGINT)
                OR (listing.state = ${AuctionState.LISTED.valueOf()} AND listing.end_time > ${Math.floor(Date.now() / 1000)}::BIGINT AND EXISTS(
                    SELECT * FROM atomicmarket_auctions_bids bid WHERE bid.market_contract = listing.market_contract AND bid.auction_id = listing.auction_id AND bid.account = ${varName}
                ))
            )`
        );
    }

    if (args.hide_empty_auctions) {
        query.addCondition('EXISTS(SELECT * FROM atomicmarket_auctions_bids bid ' +
            'WHERE bid.market_contract = listing.market_contract AND bid.auction_id = listing.auction_id)');
    }

    if (args.max_assets) {
        query.addCondition(
            `(
                SELECT COUNT(*) FROM atomicmarket_auctions_assets asset 
                WHERE asset.market_contract = listing.market_contract AND asset.auction_id = listing.auction_id
            ) <= ${args.max_assets} `
        );
    }

    if (args.min_assets) {
        query.addCondition(
            `(
                SELECT COUNT(*) FROM atomicmarket_auctions_assets asset 
                WHERE asset.market_contract = listing.market_contract AND asset.auction_id = listing.auction_id
            ) >= ${args.min_assets} `
        );
    }

    if (args.bidder.length) {
        query.addCondition('EXISTS(SELECT * FROM atomicmarket_auctions_bids bid ' +
            'WHERE bid.market_contract = listing.market_contract AND bid.auction_id = listing.auction_id AND ' +
            'bid.account = ANY(' + query.addVariable(args.bidder) + ') )');
    }

    if (args.symbol) {
        const symbols = args.symbol.split(',');
        if (symbols.length === 1) {
            query.equal('listing.token_symbol', args.symbol);
        } else {
            query.equalMany('listing.token_symbol', symbols);
        }

        if (args.min_price || args.max_price) {
            if (symbols.length > 1) {
                throw new ApiError('Price range filters require a single symbol, got multiple');
            }

            if (args.min_price) {
                query.addCondition('listing.price >= 1.0 * ' + query.addVariable(args.min_price) + ' * POWER(10, "token".token_precision)');
            }

            if (args.max_price) {
                query.addCondition('listing.price <= 1.0 * ' + query.addVariable(args.max_price) + ' * POWER(10, "token".token_precision)');
            }
        }
    } else if (args.min_price || args.max_price) {
        throw new ApiError('Price range filters require the "symbol" filter');
    }

    if (args.state) {
        const stateConditions: string[] = [];

        if (args.state.split(',').indexOf(String(AuctionApiState.WAITING.valueOf())) >= 0) {
            stateConditions.push(`(listing.state = ${AuctionState.WAITING.valueOf()})`);
        }

        if (args.state.split(',').indexOf(String(AuctionApiState.LISTED.valueOf())) >= 0) {
            stateConditions.push(`(listing.state = ${AuctionState.LISTED.valueOf()} AND listing.end_time > ${Math.floor(Date.now() / 1000)}::BIGINT)`);
        }

        if (args.state.split(',').indexOf(String(AuctionApiState.CANCELED.valueOf())) >= 0) {
            stateConditions.push(`(listing.state = ${AuctionState.CANCELED.valueOf()})`);
        }

        // A second asset row is what makes the auction a legacy bundle. The
        // lookup rides the (market_contract, auction_id) primary key prefix.
        // Both claim flags are nullable, so IS NOT TRUE rather than NOT: NOT
        // NULL is NULL, which would drop the row from every state condition.
        const bundleCondition =
            '(EXISTS (SELECT * FROM atomicmarket_auctions_assets bundle_asset ' +
            'WHERE bundle_asset.market_contract = listing.market_contract AND ' +
            'bundle_asset.auction_id = listing.auction_id AND bundle_asset.index > 1) AND ' +
            'listing.claimed_by_buyer IS NOT TRUE AND listing.claimed_by_seller IS NOT TRUE)';
        const endedBundle = dissolvesBundles ? ` AND ${bundleCondition}` : '';
        const notEndedBundle = dissolvesBundles ? ` AND NOT ${bundleCondition}` : '';

        if (args.state.split(',').indexOf(String(AuctionApiState.SOLD.valueOf())) >= 0) {
            stateConditions.push(`(listing.state = ${AuctionState.LISTED.valueOf()} AND listing.end_time <= ${Math.floor(Date.now() / 1000)}::BIGINT AND listing.buyer IS NOT NULL${notEndedBundle})`);
        }

        if (args.state.split(',').indexOf(String(AuctionApiState.INVALID.valueOf())) >= 0) {
            stateConditions.push(`(listing.state = ${AuctionState.LISTED.valueOf()} AND listing.end_time <= ${Math.floor(Date.now() / 1000)}::BIGINT AND listing.buyer IS NULL)`);

            // An ended bundle auction with a standing bid cannot settle either, so
            // it belongs here rather than in SOLD above.
            if (dissolvesBundles) {
                stateConditions.push(`(listing.state = ${AuctionState.LISTED.valueOf()} AND listing.end_time <= ${Math.floor(Date.now() / 1000)}::BIGINT AND listing.buyer IS NOT NULL${endedBundle})`);
            }
        }

        query.addCondition('(' + stateConditions.join(' OR ') + ')');
    }
}

export async function buildBuyofferFilter(values: FilterValues, query: QueryBuilder): Promise<void> {
    const args = await filterQueryArgs(values, {
        state: {type: 'string', min: 1},

        min_assets: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        max_assets: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},

        symbol: {type: 'string', min: 1},
        min_price: {type: 'float', min: 0},
        max_price: {type: 'float', min: 0}
    });

    await buildListingFilter(values, query, BUYOFFER_ASSETS_MINT_SOURCE);

    if (hasAssetFilter(values, ['collection_name']) || hasDataFilters(values)) {
        const assetQuery = new QueryBuilder(
            'SELECT * FROM atomicmarket_buyoffers_assets buyoffer_asset, ' +
            'atomicassets_assets asset LEFT JOIN atomicassets_templates "template" ON ("asset".contract = "template".contract AND "asset".template_id = "template".template_id)',
            query.buildValues()
        );

        assetQuery.addCondition('asset.contract = buyoffer_asset.assets_contract AND asset.asset_id = buyoffer_asset.asset_id');
        assetQuery.join('buyoffer_asset', 'listing', ['market_contract', 'buyoffer_id']);

        await buildAssetFilter(values, assetQuery, {
            assetTable: '"asset"',
            templateTable: '"template"',
            allowDataFilter: true
        });

        query.addCondition('EXISTS(' + assetQuery.buildString() + ')');
        query.setVars(assetQuery.buildValues());
    }

    if (args.max_assets) {
        query.addCondition(
            `(
                SELECT COUNT(*) FROM atomicmarket_buyoffers_assets asset 
                WHERE asset.market_contract = listing.market_contract AND asset.buyoffer_id = listing.buyoffer_id
            ) <= ${args.max_assets}`
        );
    }

    if (args.min_assets) {
        query.addCondition(
            `(
                SELECT COUNT(*) FROM atomicmarket_buyoffers_assets asset 
                WHERE asset.market_contract = listing.market_contract AND asset.buyoffer_id = listing.buyoffer_id
            ) >= ${args.min_assets}`
        );
    }

    if (args.symbol) {
        const symbols = args.symbol.split(',');
        if (symbols.length === 1) {
            query.equal('listing.token_symbol', args.symbol);
        } else {
            query.equalMany('listing.token_symbol', symbols);
        }

        if (args.min_price || args.max_price) {
            if (symbols.length > 1) {
                throw new ApiError('Price range filters require a single symbol, got multiple');
            }

            if (args.min_price) {
                query.addCondition('listing.price >= 1.0 * ' + query.addVariable(args.min_price) + ' * POWER(10, "token".token_precision)');
            }

            if (args.max_price) {
                query.addCondition('listing.price <= 1.0 * ' + query.addVariable(args.max_price) + ' * POWER(10, "token".token_precision)');
            }
        }
    } else if (args.min_price || args.max_price) {
        throw new ApiError('Price range filters require the "symbol" filter');
    }

    if (args.state) {
        const stateConditions: string[] = [];

        if (args.state.split(',').indexOf(String(BuyofferApiState.PENDING.valueOf())) >= 0) {
            stateConditions.push(
                `(listing.state = ${BuyofferState.PENDING.valueOf()} AND 
                    NOT EXISTS(
                        SELECT * FROM atomicmarket_buyoffers_assets buyoffer_asset, atomicassets_assets asset
                        WHERE asset.contract = buyoffer_asset.assets_contract AND asset.asset_id = buyoffer_asset.asset_id AND
                            buyoffer_asset.market_contract = listing.market_contract AND buyoffer_asset.buyoffer_id = listing.buyoffer_id AND
                            asset.owner IS DISTINCT FROM listing.seller
                    )
                )`);
        }

        if (args.state.split(',').indexOf(String(BuyofferApiState.DECLINED.valueOf())) >= 0) {
            stateConditions.push(`(listing.state = ${BuyofferState.DECLINED.valueOf()})`);
        }

        if (args.state.split(',').indexOf(String(BuyofferApiState.CANCELED.valueOf())) >= 0) {
            stateConditions.push(`(listing.state = ${BuyofferState.CANCELED.valueOf()})`);
        }

        if (args.state.split(',').indexOf(String(BuyofferApiState.ACCEPTED.valueOf())) >= 0) {
            stateConditions.push(`(listing.state = ${BuyofferState.ACCEPTED.valueOf()})`);
        }

        if (args.state.split(',').indexOf(String(BuyofferApiState.INVALID.valueOf())) >= 0) {
            stateConditions.push(
                `(listing.state = ${BuyofferState.PENDING.valueOf()} AND 
                    EXISTS(
                        SELECT * FROM atomicmarket_buyoffers_assets buyoffer_asset, atomicassets_assets asset
                        WHERE asset.contract = buyoffer_asset.assets_contract AND asset.asset_id = buyoffer_asset.asset_id AND
                            buyoffer_asset.market_contract = listing.market_contract AND buyoffer_asset.buyoffer_id = listing.buyoffer_id AND
                            asset.owner IS DISTINCT FROM listing.seller
                    )
                )`);
        }

        query.addCondition('(' + stateConditions.join(' OR ') + ')');
    }
}

export async function buildTemplateBuyofferFilter(values: FilterValues, query: QueryBuilder): Promise<void> {
    const args = await filterQueryArgs(values, {
        state: {type: 'string', min: 1},

        symbol: {type: 'string', min: 1},
        min_price: {type: 'float', min: 0},
        max_price: {type: 'float', min: 0},

        template_id: {type: 'list[bigint]'},
    });

    await buildListingFilter(values, query, TEMPLATE_BUYOFFER_ASSETS_MINT_SOURCE);

    if (hasAssetFilter(values, ['collection_name', 'template_id']) || hasDataFilters(values)) {
        const assetQuery = new QueryBuilder(
            `SELECT * FROM atomicassets_templates "template" 
                   LEFT JOIN atomicmarket_template_buyoffers_assets buyoffer_asset ON (listing.market_contract = buyoffer_asset.market_contract AND listing.buyoffer_id = buyoffer_asset.buyoffer_id)
                   LEFT JOIN atomicassets_assets asset ON (asset.contract = buyoffer_asset.assets_contract AND asset.asset_id = buyoffer_asset.asset_id)`,
            query.buildValues()
        );
        assetQuery.addCondition('"template".contract = listing.assets_contract AND "template".template_id = listing.template_id');

        await buildAssetFilter(values, assetQuery, {
            assetTable: '"asset"',
            templateTable: '"template"',
            allowDataFilter: true
        });

        query.addCondition('EXISTS(' + assetQuery.buildString() + ')');
        query.setVars(assetQuery.buildValues());
    }

    if (args.template_id.length) {
        query.equalMany('listing.template_id', args.template_id);
    }

    if (args.symbol) {
        const symbols = args.symbol.split(',');
        if (symbols.length === 1) {
            query.equal('listing.token_symbol', args.symbol);
        } else {
            query.equalMany('listing.token_symbol', symbols);
        }

        if (args.min_price || args.max_price) {
            if (symbols.length > 1) {
                throw new ApiError('Price range filters require a single symbol, got multiple');
            }

            if (args.min_price) {
                query.addCondition('listing.price >= 1.0 * ' + query.addVariable(args.min_price) + ' * POWER(10, "token".token_precision)');
            }

            if (args.max_price) {
                query.addCondition('listing.price <= 1.0 * ' + query.addVariable(args.max_price) + ' * POWER(10, "token".token_precision)');
            }
        }
    } else if (args.min_price || args.max_price) {
        throw new ApiError('Price range filters require the "symbol" filter');
    }

    if (args.state) {
        const stateConditions: string[] = [];

        if (args.state.split(',').indexOf(String(TemplateBuyofferApiState.LISTED.valueOf())) >= 0) {
            stateConditions.push(`(listing.state = ${TemplateBuyofferState.LISTED.valueOf()})`);
        }

        if (args.state.split(',').indexOf(String(TemplateBuyofferApiState.CANCELED.valueOf())) >= 0) {
            stateConditions.push(`(listing.state = ${TemplateBuyofferState.CANCELED.valueOf()})`);
        }

        if (args.state.split(',').indexOf(String(TemplateBuyofferApiState.SOLD.valueOf())) >= 0) {
            stateConditions.push(`(listing.state = ${TemplateBuyofferState.SOLD.valueOf()})`);
        }

        query.addCondition('(' + stateConditions.join(' OR ') + ')');
    }
}
