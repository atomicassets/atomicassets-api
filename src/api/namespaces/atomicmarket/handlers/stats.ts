import {AtomicMarketContext, SaleApiState} from '../index';
import {SaleState, TemplateBuyofferState} from '../../../../filler/handlers/atomicmarket';
import { buildBoundaryFilter, RequestValues } from '../../utils';
import {formatCollection, formatTemplate} from '../../atomicassets/format';
import {ApiError} from '../../../error';
import QueryBuilder from '../../../builder';
import { buildDataConditions, buildGreylistFilter } from '../../atomicassets/utils';
import {DB} from '../../../server';
import {filterQueryArgs} from '../../validation';
import { marketDissolvesBundles } from '../market-version';

export async function getAllCollectionStatsAction(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    const args = await filterQueryArgs(params, {
        symbol: {type: 'string', min: 1},
        match: {type: 'name'},
        search: {type: 'string', min: 1},

        before: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        after: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},

        collection_name: {type: 'list[name]'},
        collection_whitelist: {type: 'list[name]'},
        collection_blacklist: {type: 'list[name]'},

        sort: {type: 'string', allowedValues: ['volume', 'sales'], default: 'volume'},
        page: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER, default: 1},
        limit: {type: 'int', min: 1, max: 100, default: 100}
    });

    const symbol = await fetchSymbol(ctx.db, ctx.coreArgs.atomicmarket_account, args.symbol);

    if (!symbol) {
        throw new ApiError('Symbol not found');
    }

    const query = new QueryBuilder(
        `SELECT collection.contract, collection.collection_name, COALESCE(stats.volume, 0) volume, COALESCE(stats.sales, 0) sales
        FROM atomicassets_collections collection LEFT JOIN (
            SELECT assets_contract, collection_name, SUM(price) volume, COUNT(*) sales 
            FROM atomicmarket_stats_markets t1
            WHERE t1.market_contract = $2 AND t1.symbol = $3 ${buildRangeCondition('"time"', args.after, args.before)}
            GROUP BY t1.assets_contract, t1.collection_name
        ) stats ON (collection.contract = stats.assets_contract AND collection.collection_name = stats.collection_name)`,
        [ctx.coreArgs.atomicassets_account, ctx.coreArgs.atomicmarket_account, args.symbol]
    );

    query.addCondition('collection.contract = $1');

    if (args.match) {
        query.addCondition(`collection.collection_name ILIKE ${query.addVariable(`%${query.escapeLikeVariable(args.match)}%`)}`);
    }

    if (args.search) {
        query.addCondition(`${query.addVariable(args.search)} <% (collection.collection_name || ' ' || COALESCE(collection.data->>'name', ''))`);
    }

    if (args.collection_name.length) {
        query.equalMany('collection.collection_name', args.collection_name);
    }

    if (args.collection_whitelist.length) {
        query.equalMany('collection.collection_name', args.collection_whitelist);
    }

    if (args.collection_blacklist.length) {
        query.notMany('collection.collection_name', args.collection_blacklist);
    }

    const sortColumnMapping: { [key: string]: string } = {
        volume: 'stats.volume',
        sales: 'stats.sales'
    };

    query.append(`ORDER BY ${sortColumnMapping[args.sort] || 'stats.volume'} DESC NULLS LAST, collection_name ASC`);
    query.paginate(args.page, args.limit);

    const collectionResult = await ctx.db.query(query.buildString(), query.buildValues());

    const result = await ctx.db.query(
        'SELECT * FROM atomicassets_collections_master WHERE contract = $1 AND collection_name = ANY($2)',
        [ctx.coreArgs.atomicassets_account, collectionResult.rows.map(row => row.collection_name)]
    );

    const collectionLookup: { [key: string]: any } = result.rows.reduce((prev, current) => {
        prev[String(current.collection_name)] = current;

        return prev;
    }, {});

    return {
        symbol,
        results: collectionResult.rows.map(row => formatCollection({...row, ...collectionLookup[row.collection_name]}))
    };
}

export async function getCollectionStatsAction(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    const data = await getAllCollectionStatsAction({...params, collection_name: ctx.pathParams.collection_name}, ctx);

    if (data.results.length === 0) {
        throw new ApiError('Collection Not Found');
    }

    return {symbol: data.symbol, result: data.results[0]};
}

export async function getAllAccountStatsAction(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    const args = await filterQueryArgs(params, {
        collection_whitelist: {type: 'list[name]'},
        collection_blacklist: {type: 'list[name]'},
        collection_name: {type: 'list[name]'},

        symbol: {type: 'string', min: 1},

        before: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        after: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},

        sort: {type: 'string', allowedValues: ['sell_volume', 'buy_volume'], default: 'sell_volume'},
        page: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER, default: 1},
        limit: {type: 'int', min: 1, max: 100, default: 100}
    });

    const symbol = await fetchSymbol(ctx.db, ctx.coreArgs.atomicmarket_account, args.symbol);

    if (!symbol) {
        throw new ApiError('Symbol not found');
    }

    let queryString = buildAccountStatsQuery(args.after, args.before);
    const queryValues = [
        ctx.coreArgs.atomicmarket_account, args.symbol,
        [...args.collection_whitelist, ...args.collection_name],
        args.collection_blacklist
    ];
    let varCounter = queryValues.length;

    const sortColumnMapping = {
        sell_volume: 'sell_volume',
        buy_volume: 'buy_volume'
    };

    // @ts-ignore
    queryString += 'ORDER BY ' + sortColumnMapping[args.sort] + ' DESC NULLS LAST ' +
        'LIMIT $' + ++varCounter + ' OFFSET $' + (varCounter + 1);
    queryValues.push(args.limit);
    queryValues.push((args.page - 1) * args.limit);

    const query = await ctx.db.query(queryString, queryValues);

    return {symbol, results: query.rows};
}

export async function getAccountStatsAction(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    const args = await filterQueryArgs(params, {
        collection_whitelist: {type: 'list[name]'},
        collection_blacklist: {type: 'list[name]'},

        symbol: {type: 'string', min: 1}
    });

    const symbol = await fetchSymbol(ctx.db, ctx.coreArgs.atomicmarket_account, args.symbol);

    if (!symbol) {
        throw new ApiError('Symbol not found');
    }

    const queryString = buildAccountStatsQuery(null, null, '$5');
    const queryValues = [
        ctx.coreArgs.atomicmarket_account, args.symbol,
        args.collection_whitelist,
        args.collection_blacklist,
        ctx.pathParams.account
    ];

    const query = await ctx.db.query(queryString, queryValues);

    if (query.rowCount === 0) {
        return {symbol, result: {account: ctx.pathParams.account, sell_volume: '0', buy_volume: '0'}};
    }

    return {symbol, result: query.rows[0]};
}

export async function getSchemaStatsByCollectionV1Action(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    const args = await filterQueryArgs(params, {
        symbol: {type: 'string', min: 1},
        match: {type: 'name'},

        before: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        after: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},

        sort: {type: 'string', allowedValues: ['volume', 'listings'], default: 'volume'}
    });

    const symbol = await fetchSymbol(ctx.db, ctx.coreArgs.atomicmarket_account, args.symbol);

    if (!symbol) {
        throw new ApiError('Symbol not found');
    }

    let queryString = 'SELECT * FROM (' + buildSchemaStatsQuery(args.after, args.before) + ') x ';
    const queryValues = [ctx.coreArgs.atomicmarket_account, args.symbol, ctx.pathParams.collection_name];
    const varCounter = queryValues.length;

    const sortColumnMapping = {
        volume: 'volume',
        listings: 'listings'
    };

    if (args.match) {
        queryString += 'WHERE schema_name ILIKE $' + (varCounter + 1) + ' ';
        queryValues.push('%' + args.match + '%');
    }

    // @ts-ignore
    queryString += 'ORDER BY ' + sortColumnMapping[args.sort] + ' DESC NULLS LAST ';

    const query = await ctx.db.query(queryString, queryValues);

    return {symbol, results: query.rows};
}

export async function getSchemaStatsByCollectionV2Action(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    const args = await filterQueryArgs(params, {
        symbol: {type: 'string', min: 1},

        before: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        after: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},

        sort: {type: 'string', allowedValues: ['volume', 'sales'], default: 'volume'}
    });

    const symbol = await fetchSymbol(ctx.db, ctx.coreArgs.atomicmarket_account, args.symbol);

    if (!symbol) {
        throw new ApiError('Symbol not found');
    }

    const statsQuery = new QueryBuilder(
        'SELECT template.schema_name, SUM(price.price) volume, COUNT(*) sales ' +
        'FROM atomicmarket_stats_prices_master price, atomicassets_templates "template" '
    );

    statsQuery.addCondition('price.assets_contract = template.contract AND price.template_id = template.template_id');

    statsQuery.equal('price.market_contract', ctx.coreArgs.atomicmarket_account);
    statsQuery.equal('price.symbol', args.symbol);
    statsQuery.equal('price.collection_name', ctx.pathParams.collection_name);

    if (args.after) {
        statsQuery.addCondition('price.time > ' + statsQuery.addVariable(args.after) + '::BIGINT');
    }

    if (args.before) {
        statsQuery.addCondition('price.time < ' + statsQuery.addVariable(args.before) + '::BIGINT');
    }

    statsQuery.group(['template.contract', 'template.collection_name', 'template.schema_name']);

    const schemaStatsQuery = new QueryBuilder(`
        WITH stats AS MATERIALIZED (
            ${statsQuery.buildString()}
        ), schemas AS MATERIALIZED (
            SELECT schema_name
            FROM atomicassets_asset_counts
    `, statsQuery.buildValues());

    schemaStatsQuery.equal('contract', ctx.coreArgs.atomicassets_account);
    schemaStatsQuery.equal('collection_name', ctx.pathParams.collection_name);
    schemaStatsQuery.group(['schema_name']);
    schemaStatsQuery.having('SUM(owned) > 0');

    const sortColumnMapping = {
        volume: 'volume',
        sales: 'sales'
    };
    schemaStatsQuery.append(`
        )

        SELECT
            schemas.schema_name,
            COALESCE(stats.volume, 0) volume,
            COALESCE(stats.sales, 0) sales
        FROM schemas
            LEFT OUTER JOIN stats USING (schema_name)
            
        ORDER BY ${sortColumnMapping[args.sort as keyof typeof sortColumnMapping]} DESC
    `);

    const {rows} = await ctx.db.query<{ schema_name: string, volume: string, sales: string }>(schemaStatsQuery.buildString(),
        schemaStatsQuery.buildValues()
    );

    const result = await ctx.db.query(
        `SELECT json_object_agg(schema_name, row_to_json(s)) schema_lookup
        FROM atomicassets_schemas_master s WHERE contract = $1 AND collection_name = $2 AND schema_name = ANY ($3)`,
        [ctx.coreArgs.atomicassets_account, ctx.pathParams.collection_name, rows.map((row: any) => row.schema_name)]
    );
    const schemaLookup: { [key: string]: any } = result.rows[0].schema_lookup || {};

    return {
        symbol,
        results: rows.map((row: any) => ({
            ...row,
            schema: schemaLookup[String(row.schema_name)]
        }))
    };
}

function numericBound(params: RequestValues, key: string): string | undefined {
    const value = params[key];
    if (value == null || value === '') return undefined;
    if ((typeof value !== 'number' && typeof value !== 'string') || !Number.isFinite(Number(value))) {
        throw new ApiError(`Invalid value for parameter ${key}`, 400);
    }
    // JSON numbers may stringify in exponent notation, which the decimal validator rejects.
    if (typeof value === 'number' && key.endsWith('_price')) {
        return value.toLocaleString('en-US', {useGrouping: false, maximumSignificantDigits: 21});
    }
    return String(value);
}

function filterCount(query: QueryBuilder, column: string, min?: number, max?: number): void {
    if (min !== undefined) query.addCondition(`COALESCE(${column}, 0) >= ${query.addVariable(min)}`);
    if (max !== undefined) query.addCondition(`COALESCE(${column}, 0) <= ${query.addVariable(max)}`);
}

function filterPrice(priced: QueryBuilder, min?: string, max?: string): void {
    for (const [bound, operator] of [[min, '>='], [max, '<=']] as const) {
        if (bound !== undefined) {
            priced.addCondition(`master.raw_price ${operator} ${priced.addVariable(bound)}::numeric * power(10::numeric, master.raw_token_precision)`);
        }
    }
}

interface TemplateListingOptions {
    bulk: boolean;
    compact: 'clean' | 'pending' | false;
    minCount?: number;
    maxCount?: number;
    includeListings: boolean;
    hideUnlisted: boolean;
    min?: string;
    max?: string;
    sort: 'volume' | 'sales' | 'price' | 'listing_count' | 'name';
    order: 'asc' | 'desc';
    page: number;
    limit: number;
}

// The stored winners and memberships move together in the worker transaction.
// Replace pending sales in the ranking snapshot, including both sides of a
// move between templates. Only changed groups need a new floor lookup.
function compactTemplateWinners(clean: boolean): string {
    const scope = 'market_contract = $2 AND assets_contract = $1 AND settlement_symbol = $3';
    const winners = `SELECT template_id AS id, sale_id, listing_count, listing_price,
        final_price, listing_symbol, sale_assets, sale_collection, sale_symbol
        FROM atomicmarket_template_listing_winners WHERE ${scope}`;
    if (clean) return `(${winners}) winner ON winner.id = candidate.template_id`;
    return `(
        WITH pending AS MATERIALIZED (
            SELECT DISTINCT sale_id FROM atomicmarket_template_listing_keys WHERE market_contract = $2
        ), fresh AS MATERIALIZED (
            SELECT live.* FROM pending p CROSS JOIN LATERAL (
                SELECT * FROM atomicmarket_template_listings_live
                WHERE ${scope} AND sale_id = p.sale_id OFFSET 0
            ) live
        ), changes AS MATERIALIZED (
            SELECT template_id, sum(delta) AS delta FROM (
                SELECT template_id, 1 AS delta FROM fresh
                UNION ALL
                SELECT old.template_id, -1 FROM pending p CROSS JOIN LATERAL (
                    SELECT template_id FROM atomicmarket_template_listings
                    WHERE ${scope} AND sale_id = p.sale_id OFFSET 0
                ) old
            ) membership GROUP BY template_id
        ), best AS (
            SELECT DISTINCT ON (template_id) * FROM (
                SELECT * FROM fresh
                UNION ALL
                SELECT retained.* FROM changes c CROSS JOIN LATERAL (
                    SELECT * FROM atomicmarket_template_listings
                    WHERE ${scope} AND template_id = c.template_id
                        AND sale_id NOT IN (SELECT sale_id FROM pending)
                    ORDER BY price NULLS LAST, sale_id LIMIT 1
                ) retained
            ) contenders ORDER BY template_id, price NULLS LAST, sale_id
        )
        ${winners} AND template_id NOT IN (SELECT template_id FROM changes)
        UNION ALL
        SELECT b.template_id, b.sale_id, COALESCE(w.listing_count, 0) + c.delta,
            b.listing_price, b.final_price, b.listing_symbol, b.sale_assets, b.sale_collection, b.sale_symbol
        FROM best b JOIN changes c USING (template_id)
        LEFT JOIN atomicmarket_template_listing_winners w
            ON w.market_contract = $2 AND w.assets_contract = $1 AND w.settlement_symbol = $3
            AND w.template_id = b.template_id
    ) winner ON winner.id = candidate.template_id`;
}

// Select by indexed price first. The displayed price uses the current oracle,
// and is null when a required sales_master join is missing.
function rankTemplateFloors(eligible: QueryBuilder, options: TemplateListingOptions): QueryBuilder {
    const floors = new QueryBuilder(`
        SELECT master.* FROM (
            SELECT selected.*, token.token_precision AS raw_token_precision,
                CASE WHEN collection.contract IS NOT NULL AND token.token_symbol IS NOT NULL THEN
                    calc_listing_price(selected.final_price, selected.listing_price, pair.invert_delphi_pair,
                        delphi.median, delphi.quote_precision, delphi.base_precision, delphi.median_precision)
                END AS raw_price
            FROM (${eligible.buildString()}) selected
            LEFT JOIN atomicassets_collections collection ON collection.contract = selected.sale_assets
                AND collection.collection_name = selected.sale_collection
            LEFT JOIN atomicmarket_tokens token ON token.market_contract = $2 AND token.token_symbol = selected.sale_symbol
            LEFT JOIN atomicmarket_symbol_pairs pair ON pair.market_contract = $2
                AND pair.listing_symbol = selected.listing_symbol AND pair.settlement_symbol = selected.sale_symbol
            LEFT JOIN delphioracle_pairs delphi ON delphi.contract = pair.delphi_contract
                AND delphi.delphi_pair_name = pair.delphi_pair_name
        ) master
    `, eligible.buildValues());
    filterPrice(floors, options.min, options.max);
    floors.append(`ORDER BY master.raw_price ${options.order} NULLS LAST, master.template_id ASC`);
    return floors.paginate(options.page, options.limit);
}

// Read eligibility and price in one snapshot. A sale may close between two pool queries.
function withTemplateListings(templates: QueryBuilder, templateOrder: string, options: TemplateListingOptions): QueryBuilder {
    const {includeListings, hideUnlisted, min, max, sort, order, page, limit} = options;
    const byCount = sort === 'listing_count';
    const needsPrice = sort === 'price' || min !== undefined || max !== undefined;
    const needsCount = byCount || options.minCount !== undefined || options.maxCount !== undefined;
    const countOnly = needsCount && !needsPrice && !includeListings;
    const ranking = byCount ? `ORDER BY listing_count ${order}, template_id ASC` : templateOrder;

    // Skip earlier pages before listing probes only when listings cannot affect membership or order.
    if (!hideUnlisted && !needsPrice && !needsCount) templates.paginate(page, limit);
    else if (!options.bulk) templates.append('OFFSET 0');

    // Keep counts as bigint through pagination. PostgreSQL returns them as strings to the API.
    const countColumn = includeListings || needsCount ? ', COALESCE(winner.listing_count, 0) AS listing_count' : '';
    const winnerColumns = countOnly ? 'count(*) AS listing_count'
        : 'listing.sale_id' + (includeListings || needsCount ? ', count(*) OVER () AS listing_count' : '');
    const listingFilter = `listing.market_contract = $2 AND listing.assets_contract = $1
        AND listing.settlement_symbol = $3 AND listing.sale_state = 1`;
    const saleKey = 'sale.market_contract = listing.market_contract AND sale.sale_id = listing.sale_id';
    const offerJoin = 'LEFT JOIN atomicassets_offers offer ON offer.contract = sale.assets_contract AND offer.offer_id = sale.offer_id';
    const live = 'atomicmarket_get_sale_state(sale.state, offer.state) = 1';
    // The sales filter stores a distinct t<id> token per template, including in bundles.
    // For global listing sorts, scan live listings once instead of probing every template.
    // Test the two states directly: the planner cannot estimate the sale state function.
    // PostgreSQL compares arrays lexicographically with null elements last.
    // Pick the same (indexed price, sale ID) as the lateral probe while counting in one pass.
    const bulkColumns = countOnly ? '' : ', (min(ARRAY[price, sale_id]))[2] AS sale_id';
    const bulkPrice = options.compact && sort === 'price';
    const winners = options.compact ? compactTemplateWinners(options.compact === 'clean') : options.bulk ? `(
        SELECT substring(token from 2)::bigint AS id, count(*) AS listing_count${bulkColumns}
        FROM (
            SELECT listing.sale_id, listing.price, unnest(listing.filter) AS token
            FROM atomicmarket_sales_filters listing
            JOIN atomicmarket_sales sale ON ${saleKey}
            ${offerJoin}
            WHERE ${listingFilter} AND sale.state = 1 AND offer.state = 0
        ) expanded
        WHERE token LIKE 't%'
        GROUP BY 1
    ) winner ON winner.id = candidate.template_id` : `LATERAL (
        SELECT ${winnerColumns}
        FROM atomicmarket_sales_filters listing
        WHERE ${listingFilter}
            AND listing.filter @> ARRAY['t' || candidate.template_id]
            -- Keep the live check indexed by sale ID for small candidate sets.
            AND EXISTS (SELECT 1 FROM atomicmarket_sales sale ${offerJoin} WHERE ${saleKey} AND ${live} OFFSET 0)
        -- Avoid an ordered scan of the global price index for each template.
        ${countOnly ? 'HAVING count(*) > 0' : 'ORDER BY listing.price + 0 ASC NULLS LAST, listing.sale_id LIMIT 1'}
    ) winner ON true`;
    const eligible = new QueryBuilder(`
        SELECT candidate.*${countOnly ? '' : ', winner.sale_id'}${countColumn}
            ${bulkPrice ? ', winner.listing_price, winner.final_price, winner.listing_symbol, winner.sale_assets, winner.sale_collection, winner.sale_symbol' : ''}
        FROM (${templates.buildString()}) candidate
        ${hideUnlisted ? 'JOIN' : 'LEFT JOIN'} ${winners}
    `, templates.buildValues());
    filterCount(eligible, 'winner.listing_count', options.minCount, options.maxCount);
    if (!needsPrice) {
        eligible.append(ranking);
        if (hideUnlisted || needsCount) eligible.paginate(page, limit);
        if (countOnly) return eligible;
    }

    // Bounds and ordering use the displayed amount, which can differ from the indexed price.
    // Without price options only convert the winners on the requested page.
    const summary = `CASE WHEN master.raw_price IS NULL THEN NULL ELSE
        master.price::jsonb || jsonb_build_object('amount', master.raw_price::text)
    END AS lowest_listing_price`;
    const selected = bulkPrice ? rankTemplateFloors(eligible, options) : eligible;
    if (bulkPrice && !includeListings) return selected;
    const priced = new QueryBuilder(`
        SELECT selected.*${sort === 'price' && !bulkPrice ? ', master.raw_price' : ''}${includeListings ? ', ' + summary : ''}
        FROM (${selected.buildString()}) selected
        LEFT JOIN LATERAL (
            SELECT price, raw_price, raw_token_precision FROM atomicmarket_sales_master
            WHERE market_contract = $2 AND sale_id = selected.sale_id
            LIMIT 1
        ) master ON true
    `, selected.buildValues());
    if (bulkPrice) return priced.append(`ORDER BY selected.raw_price ${order} NULLS LAST, template_id ASC`);
    if (!needsPrice) return priced.append(ranking);

    filterPrice(priced, min, max);
    priced.append(sort === 'price' ? `ORDER BY master.raw_price ${order} NULLS LAST, template_id ASC` : ranking);
    return priced.paginate(page, limit);
}

export interface TemplateListingSummary {
    listing_count: string;
    lowest_listing_price: {
        amount: string;
        token_precision: number;
        token_symbol: string;
        token_contract: string;
    } | null;
}

export async function getTemplateStatsAction(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    // Keep the original decimal strings for PostgreSQL numeric arithmetic.
    const min = numericBound(params, 'min_price');
    const max = numericBound(params, 'max_price');
    const args = await filterQueryArgs({
        ...params, min_price: min, max_price: max,
        min_sales: numericBound(params, 'min_sales'),
        max_sales: numericBound(params, 'max_sales'),
        min_listing_count: numericBound(params, 'min_listing_count'),
        max_listing_count: numericBound(params, 'max_listing_count')
    }, {
        symbol: {type: 'string', min: 1},

        collection_name: {type: 'list[name]'},
        schema_name: {type: 'list[name]'},
        template_id: {type: 'list[bigint]'},

        hide_unlisted_templates: {type: 'bool', default: false},
        include_deleted: {type: 'bool', default: false},
        include_listings: {type: 'bool', default: false},

        search: {type: 'string', min: 1},

        min_sales: {type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER},
        max_sales: {type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER},
        min_listing_count: {type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER},
        max_listing_count: {type: 'int', min: 0, max: Number.MAX_SAFE_INTEGER},
        min_price: {type: 'float', min: 0},
        max_price: {type: 'float', min: 0},
        sort: {type: 'string', allowedValues: ['volume', 'sales', 'price', 'listing_count', 'name'], default: 'volume'},
        order: {type: 'string', allowedValues: ['asc', 'desc'], default: 'desc'},
        page: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER, default: 1},
        limit: {type: 'int', min: 1, max: 1000, default: 100},

        before: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        after: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER}
    });

    if (args.min_price > args.max_price) {
        throw new ApiError('Min price cannot be greater than max price', 400);
    }
    if (args.min_sales > args.max_sales) {
        throw new ApiError('Min sales cannot be greater than max sales', 400);
    }
    if (args.min_listing_count > args.max_listing_count) {
        throw new ApiError('Min listing count cannot be greater than max listing count', 400);
    }
    const hasPriceBounds = min !== undefined || max !== undefined;
    const hasCountBounds = args.min_listing_count !== undefined || args.max_listing_count !== undefined;
    const listingSort = args.sort === 'price' || args.sort === 'listing_count';
    const needsListings = args.include_listings || listingSort || hasPriceBounds || hasCountBounds;

    const symbol = await fetchSymbol(ctx.db, ctx.coreArgs.atomicmarket_account, args.symbol);

    if (!symbol) {
        throw new ApiError('Symbol not found');
    }

    // Match formatTemplate and /v1/templates when both data columns supply a name.
    const nameColumn = args.sort === 'name'
        ? ', (COALESCE(template.mutable_data, \'{}\') || COALESCE(template.immutable_data, \'{}\'))->>\'name\' AS template_name'
        : '';
    const deferHistory = listingSort && args.min_sales === undefined && args.max_sales === undefined;
    const history = `
        SELECT template_id, SUM(price) AS volume, COUNT(*) AS sales
        FROM atomicmarket_stats_prices_master asp
        WHERE assets_contract = $1 AND market_contract = $2 AND symbol = $3
            AND template_id IS NOT NULL ${buildRangeCondition('asp.time', args.after, args.before)}
        ${deferHistory ? 'AND asp.template_id = page.template_id' : ''}
        GROUP BY template_id`;
    const query = new QueryBuilder('', [ctx.coreArgs.atomicassets_account, ctx.coreArgs.atomicmarket_account, args.symbol]);
    query.addCondition('template.contract = $1');
    filterCount(query, 'stats.sales', args.min_sales, args.max_sales);

    if (!args.include_deleted) {
        query.isNull('template.deleted_at_block');
    }

    const {whitelistSize} = await buildGreylistFilter(params, query, {
        collectionName: '"template".collection_name', useCollectionArray: listingSort
    });
    await buildBoundaryFilter(params, query, '"template".template_id', 'int', null);
    buildDataConditions(params, query, {templateTable: '"template"'});

    if (args.hide_unlisted_templates && !needsListings) {
        query.addCondition(`EXISTS(
            SELECT sale_id FROM atomicmarket_sales_filters_listed listing
            WHERE listing.assets_contract = template.contract AND array['t' || template.template_id] && listing.filter
        )`);
    }

    if (args.collection_name.length > 0) {
        query.equalMany('template.collection_name', args.collection_name);
    }

    if (args.schema_name.length > 0) {
        query.equalMany('template.schema_name', args.schema_name);
    }

    const sortColumn = args.sort === 'name' ? 'template_name' : args.sort;
    const order = listingSort ? '' : `ORDER BY ${sortColumn} ${args.order} NULLS LAST, template_id ASC`;
    const wholeCollections = !args.schema_name.length && !args.template_id.length
        && !params.ids && !params.search && !params.match && !params.lower_bound && !params.upper_bound
        && (whitelistSize === undefined || whitelistSize > 10)
        && !Object.keys(params).some(key => /^(template_)?data[.:]/.test(key));
    const broad = wholeCollections && !args.collection_name.length;
    // Whole collections can probe the same winners by template ID. Keep the
    // existing scoped live plan during backfill and for narrower searches.
    const ready = `(value::jsonb->>'ready')::boolean AND
        NOT EXISTS (SELECT FROM atomicmarket_template_listing_updates WHERE id = 0)`;
    const probe = async () => (await ctx.db.query(`
        SELECT ${ready} AS ready, xmin::text AS generation,
            EXISTS (SELECT FROM atomicmarket_template_listing_updates) AS pending
        FROM dbinfo WHERE name = 'atomicmarket_template_listings'
    `)).rows[0];
    let progress = wholeCollections && listingSort ? await probe() : undefined;
    const fetchPage = async (prefix?: number, clean = false) => {
        const ranked = prefix ? `${history} HAVING ${args.sort === 'volume' ? 'SUM(price)' : 'COUNT(*)'} > 0
            ORDER BY ${sortColumn} DESC, template_id ASC LIMIT ${prefix}` : history;
        const templates = new QueryBuilder(deferHistory ? `
            SELECT template.template_id FROM atomicassets_templates template ${query.buildString()}
        ` : `
            SELECT template.template_id, COALESCE(stats.volume, 0) AS volume,
                COALESCE(stats.sales, 0) AS sales${nameColumn}
            FROM atomicassets_templates template
            ${prefix || args.min_sales > 0 ? 'JOIN' : 'LEFT JOIN'} (${ranked}) stats ON stats.template_id = template.template_id
            ${query.buildString()}
        `, [...query.buildValues()]);
        // When listing eligibility drives a broad search, join winners before sorting.
        const bulk = progress?.ready || (broad && !prefix
            && (listingSort || hasPriceBounds || hasCountBounds || args.hide_unlisted_templates));
        if (!bulk || !needsListings) templates.append(order);
        const page = needsListings
            ? withTemplateListings(templates, order, {
                bulk, compact: bulk && progress?.ready ? (clean ? 'clean' : 'pending') : false,
                includeListings: args.include_listings, hideUnlisted: args.hide_unlisted_templates || hasPriceBounds || args.min_listing_count > 0,
                minCount: args.min_listing_count, maxCount: args.max_listing_count,
                min, max, sort: args.sort, order: args.order, page: args.page, limit: args.limit
            })
            : templates.paginate(args.page, args.limit);
        // A reset or overflow can invalidate either compact plan after the probe.
        if (progress?.ready) {
            page.addCondition(`EXISTS (SELECT FROM dbinfo WHERE name = 'atomicmarket_template_listings' AND ${ready})`);
        }
        if (clean) {
            page.addCondition('NOT EXISTS (SELECT FROM atomicmarket_template_listing_updates)');
        }
        // Listing ranks without sales bounds need history only for the requested page.
        // Keep the indexed (template_id, time) probes in the listing snapshot.
        if (deferHistory) {
            return ctx.db.query(`
                SELECT page.*, COALESCE(stats.volume, 0) AS volume, COALESCE(stats.sales, 0) AS sales
                FROM (${page.buildString()}) page
                LEFT JOIN LATERAL (${history}) stats ON true
                ORDER BY page.${args.sort === 'price' ? 'raw_price' : 'listing_count'} ${args.order} NULLS LAST, page.template_id ASC
            `, page.buildValues());
        }
        return ctx.db.query(page.buildString(), page.buildValues());
    };

    // A full page from a prefix of the same total order is exact even after eligibility filters.
    // Discard a short page entirely so zero-activity templates and all summaries share one snapshot.
    const end = args.page * args.limit;
    const recentLeaders = args.after && args.max_sales !== 0 && args.order === 'desc' && ['sales', 'volume'].includes(args.sort)
        && end <= 250 && broad;
    let templateQuery = recentLeaders ? await fetchPage(end * 4) : undefined;
    if (progress?.ready) {
        templateQuery = await fetchPage(undefined, !progress.pending);
        if (!templateQuery.rows.length && !progress.pending) templateQuery = await fetchPage();
        // A rebuild can finish between the ranking snapshot and this recheck.
        if (!templateQuery.rows.length) {
            const current = await probe();
            if (!current?.ready || current.generation !== progress.generation) {
                progress = undefined;
                templateQuery = await fetchPage();
            }
        }
    } else if (!templateQuery || templateQuery.rows.length < args.limit) {
        templateQuery = await fetchPage();
    }

    const templateLookup: { [key: string]: any } = {};
    const result = await ctx.db.query(
        'SELECT * FROM atomicassets_templates_master WHERE contract = $1 AND template_id = ANY ($2)',
        [ctx.coreArgs.atomicassets_account, templateQuery.rows.map((row: any) => row.template_id)]
    );

    result.rows.forEach((row: any) => {
        templateLookup[String(row.template_id)] = row;
    });

    return {
        symbol,
        results: templateQuery.rows.map((row: any) => ({
            ...(args.include_listings ? {
                listing_count: row.listing_count, lowest_listing_price: row.lowest_listing_price
            } satisfies TemplateListingSummary : {}),
            sales: row.sales,
            volume: row.volume,
            template: formatTemplate(templateLookup[String(row.template_id)])
        }))
    };
}

interface DepthLevel {
    price: string;
    count: string;
    cumulative_count: string;
}

interface DepthSide {
    levels: DepthLevel[];
    level_count: string;
    total: string;
}

export async function getTemplateDepthAction(params: RequestValues, ctx: AtomicMarketContext): Promise<{
    template_id: string;
    symbol: Awaited<ReturnType<typeof fetchSymbol>>;
    bids: DepthSide;
    asks: DepthSide;
    spread: string | null;
}> {
    const {template_id} = await filterQueryArgs(ctx.pathParams, {template_id: {type: 'bigint'}});
    const args = await filterQueryArgs(params, {
        symbol: {type: 'string', min: 1},
        limit: {type: 'int', min: 2, max: 1000, default: 1000},
        include_deleted: {type: 'bool', default: false},
        collection_name: {type: 'list[name]'},
        schema_name: {type: 'list[name]'}
    });
    if (!template_id || template_id.startsWith('-')) throw new ApiError('Invalid template_id', 400);
    const {atomicassets_account, atomicmarket_account} = ctx.coreArgs;
    const symbol = await fetchSymbol(ctx.db, atomicmarket_account, args.symbol);
    if (!symbol) throw new ApiError('Symbol not found', 400);

    const template = new QueryBuilder('SELECT template_id FROM atomicassets_templates',
        [atomicassets_account, atomicmarket_account, args.symbol, template_id, args.limit]);
    // QueryBuilder may reuse $4 for a digit-only collection or schema name.
    template.addCondition('contract = $1 AND template_id = $4::text::bigint');
    if (!args.include_deleted) template.isNull('deleted_at_block');
    if (args.collection_name.length) template.equalMany('collection_name', args.collection_name);
    if (args.schema_name.length) template.equalMany('schema_name', args.schema_name);
    await buildGreylistFilter(params, template, {collectionName: 'collection_name'});

    // A market that dissolves bundles cancels such a listing on purchase, so nobody can fill it.
    const bundleFilter = await marketDissolvesBundles(ctx.db, atomicmarket_account) ? 'AND listing.asset_count <= 1' : '';

    // The index can lag the oracle. Reprice matching sales using the indexer's
    // conversion function without loading the full sales view for every order.
    const {rows} = await ctx.db.query<DepthLevel & {side: 'bids' | 'asks', level_count: string}>(`
        WITH target AS (${template.buildString()}),
        levels AS (
            SELECT 'bids' AS side, bid.price, count(*) AS count
            FROM atomicmarket_template_buyoffers bid
            WHERE EXISTS (SELECT FROM target) AND bid.template_id = $4::text::bigint
                AND bid.assets_contract = $1 AND bid.market_contract = $2
                AND bid.token_symbol = $3 AND bid.state = ${TemplateBuyofferState.LISTED}
            GROUP BY bid.price
            UNION ALL
            SELECT 'asks', calc_listing_price(sale.final_price, sale.listing_price, pair.invert_delphi_pair,
                oracle.median, oracle.quote_precision, oracle.base_precision, oracle.median_precision), count(*)
            FROM atomicmarket_sales_filters listing
            JOIN atomicmarket_sales sale ON sale.market_contract = listing.market_contract AND sale.sale_id = listing.sale_id
            JOIN atomicassets_offers offer ON offer.contract = sale.assets_contract AND offer.offer_id = sale.offer_id
            -- Only a positive median converts a price. The conversion divides by it for direct pairs.
            LEFT JOIN (
                atomicmarket_symbol_pairs pair
                JOIN delphioracle_pairs oracle ON oracle.contract = pair.delphi_contract
                    AND oracle.delphi_pair_name = pair.delphi_pair_name AND oracle.median > 0
            ) ON pair.market_contract = sale.market_contract
                AND pair.listing_symbol = sale.listing_symbol AND pair.settlement_symbol = sale.settlement_symbol
            WHERE EXISTS (SELECT FROM target) AND listing.filter && ARRAY['t' || $4::text]
                AND listing.assets_contract = $1 AND listing.market_contract = $2
                AND listing.settlement_symbol = $3 AND listing.sale_state = 1
                AND atomicmarket_get_sale_state(sale.state, offer.state) = 1
                -- Without a conversion the amount is in the listing currency, and the sale cannot settle.
                AND (sale.listing_symbol = sale.settlement_symbol OR oracle.median IS NOT NULL)
                ${bundleFilter}
            GROUP BY 2
        ), depth AS (
            SELECT *, sum(count) OVER book AS cumulative_count, row_number() OVER book AS position,
                count(*) OVER (PARTITION BY side) AS level_count
            FROM levels
            WINDOW book AS (PARTITION BY side ORDER BY CASE WHEN side = 'bids' THEN -price ELSE price END)
        )
        SELECT side, price::text, count::text, cumulative_count::text, level_count::text
        FROM depth
        -- Sample evenly across the intervals between first and last, after summing all levels.
        WHERE level_count <= $5 OR (position - 1) * ($5 - 1) % NULLIF(level_count - 1, 0) < $5 - 1
        ORDER BY side, position
    `, template.buildValues());

    const bids: DepthSide = {levels: [], level_count: '0', total: '0'};
    const asks: DepthSide = {levels: [], level_count: '0', total: '0'};
    for (const {side, level_count, ...level} of rows) {
        const book = side === 'bids' ? bids : asks;
        book.levels.push(level);
        book.level_count = level_count;
        book.total = level.cumulative_count;
    }
    const spread = bids.levels.length && asks.levels.length
        ? String(BigInt(asks.levels[0].price) - BigInt(bids.levels[0].price)) : null;
    return {template_id, symbol, bids, asks, spread};
}

export async function getMarketStatsAction(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    const args = await filterQueryArgs(params, {
        collection_whitelist: {type: 'list[name]'},
        collection_blacklist: {type: 'list[name]'},

        symbol: {type: 'string', min: 1},
        before: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        after: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER}
    });

    const symbol = await fetchSymbol(ctx.db, ctx.coreArgs.atomicmarket_account, args.symbol);

    if (!symbol) {
        throw new ApiError('Symbol not found');
    }

    let queryString = 'SELECT * FROM (' + buildMarketStatsQuery(args.after, args.before) + ') x ';
    const queryValues = [
        ctx.coreArgs.atomicmarket_account, args.symbol,
        args.collection_whitelist,
        args.collection_blacklist,
    ];

    // @ts-ignore
    queryString += 'ORDER BY maker_volume + taker_volume DESC NULLS LAST ';

    const query = await ctx.db.query(queryString, queryValues);

    return {
        symbol,
        results: query.rows
    };
}

export async function getStatsGraphAction(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    const args = await filterQueryArgs(params, {
        collection_whitelist: {type: 'list[name]'},
        collection_blacklist: {type: 'list[name]'},

        taker_marketplace: {type: 'string'},
        maker_marketplace: {type: 'string'},

        symbol: {type: 'string', min: 1},
        before: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        after: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER}
    });

    const symbol = await fetchSymbol(ctx.db, ctx.coreArgs.atomicmarket_account, args.symbol);

    if (!symbol) {
        throw new ApiError('Symbol not found');
    }

    let queryString = `SELECT div("time", 24 * 3600 * 1000) "time_block", COUNT(*) sales, SUM(price) volume, MAX(price) "max" 
                FROM atomicmarket_stats_markets
                WHERE market_contract = $1 AND symbol = $2
                    ${buildRangeCondition('"time"', args.after, args.before)}
                    ${getGreylistCondition('collection_name', 3, 4)}
               `;
    const queryValues = [
        ctx.coreArgs.atomicmarket_account, args.symbol,
        args.collection_whitelist,
        args.collection_blacklist,
    ];
    let varCounter = queryValues.length;

    if (typeof args.taker_marketplace === 'string') {
        queryString += 'AND taker_marketplace = $' + ++varCounter + ' ';
        queryValues.push(args.taker_marketplace);
    }

    if (typeof args.maker_marketplace === 'string') {
        queryString += 'AND maker_marketplace = $' + (varCounter + 1) + ' ';
        queryValues.push(args.maker_marketplace);
    }

    queryString += 'GROUP BY "time_block" ORDER BY "time_block" ASC';

    const query = await ctx.db.query(queryString, queryValues);

    return {
        symbol,
        results: query.rows.map(row => ({
            sales: row.sales,
            volume: row.volume,
            max: row.max,
            time: String(row.time_block * 3600 * 24 * 1000)
        }))
    };
}

export async function getStatsSalesAction(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    const args = await filterQueryArgs(params, {
        symbol: {type: 'string', min: 1}
    });

    const symbol = await fetchSymbol(ctx.db, ctx.coreArgs.atomicmarket_account, args.symbol);

    if (!symbol) {
        throw new ApiError('Symbol not found');
    }

    const query = new QueryBuilder('SELECT SUM(final_price) volume, COUNT(*) sales FROM atomicmarket_sales');

    query.equal('market_contract', ctx.coreArgs.atomicmarket_account);
    query.equal('settlement_symbol', args.symbol);
    query.equal('state', SaleState.SOLD.valueOf());

    await buildGreylistFilter(params, query, {collectionName: 'collection_name'});

    const result = await ctx.db.query(query.buildString(), query.buildValues());

    return {symbol, result: result.rows[0]};
}

function getSaleSubCondition(state: SaleApiState, table: string, after?: number, before?: number, filterState: boolean = true): string {
    if (state.valueOf() === SaleApiState.LISTED.valueOf()) {
        let queryString = '';

        if (filterState) {
            queryString += 'AND ' + table + '.state = ' + SaleState.LISTED.valueOf() + ' ';
        }

        if (typeof after === 'number') {
            queryString += 'AND ' + table + '.created_at_time > ' + after + '::BIGINT ';
        }

        if (typeof before === 'number') {
            queryString += 'AND ' + table + '.created_at_time < ' + before + '::BIGINT ';
        }

        return queryString;
    } else if (state.valueOf() === SaleApiState.SOLD.valueOf()) {
        let queryString = '';

        if (filterState) {
            queryString += 'AND ' + table + '.state = ' + SaleState.SOLD.valueOf() + ' ';
        }

        if (typeof after === 'number') {
            queryString += 'AND ' + table + '.updated_at_time > ' + after + '::BIGINT ';
        }

        if (typeof before === 'number') {
            queryString += 'AND ' + table + '.updated_at_time < ' + before + '::BIGINT ';
        }

        return queryString;
    }

    throw new Error('Sale State not supported');
}

function getGreylistCondition(column: string, whitelistVar: number, blacklistVar: number): string {
    return 'AND (' + column + ' = ANY ($' + whitelistVar + ') OR CARDINALITY($' + whitelistVar + ') = 0) AND ' +
        '(NOT (' + column + '  = ANY ($' + blacklistVar + ')) OR CARDINALITY($' + blacklistVar + ') = 0) ';
}

function buildRangeCondition(column: string, after?: number, before?: number): string {
    let queryStr = '';

    if (typeof after === 'number') {
        queryStr += ` AND ${column} > ${after} `;
    }

    if (typeof before === 'number') {
        queryStr += ` AND ${column} < ${before} `;
    }

    return queryStr;
}

function buildAccountStatsQuery(after?: number, before?: number, account?: string): string {
    return `
        SELECT u.account,
            COALESCE(SUM(CASE WHEN u.account = buyer THEN price END), 0) buy_volume,
            COALESCE(SUM(CASE WHEN u.account = seller THEN price END), 0) sell_volume
        FROM atomicmarket_stats_markets
            CROSS JOIN LATERAL UNNEST(ARRAY[buyer, seller]) u(account)
        WHERE market_contract = $1 AND symbol = $2
            ${account ? `AND (seller = ${account} OR buyer = ${account}) AND u.account = ${account}` :''} 
            ${buildRangeCondition('"time"', after, before)}
            ${getGreylistCondition('collection_name', 3, 4)}
        GROUP BY u.account
        `;
}

function buildSchemaStatsQuery(after?: number, before?: number): string {
    return `
        SELECT 
            asset.contract, asset.collection_name, asset.schema_name, 
            SUM(final_price) FILTER (WHERE 1 = 1 ${getSaleSubCondition(SaleApiState.SOLD, 'sale', after, before)}) volume, 
            COUNT(*) FILTER (WHERE 1 = 1 ${getSaleSubCondition(SaleApiState.SOLD, 'sale', after, before)}) sales, 
            COUNT(*) FILTER (WHERE 1 = 1 ${getSaleSubCondition(SaleApiState.LISTED, 'sale', after, before)}) listings
        FROM
            atomicmarket_sales sale, atomicassets_assets asset, atomicassets_offers_assets offer_asset
        WHERE
            sale.assets_contract = offer_asset.contract AND sale.offer_id = offer_asset.offer_id AND
            offer_asset.contract = asset.contract AND offer_asset.asset_id = asset.asset_id AND
            sale.market_contract = $1 AND sale.settlement_symbol = $2 AND sale.collection_name = $3 AND 
            sale."state" IN (${SaleState.LISTED.valueOf()}, ${SaleState.SOLD.valueOf()})
        GROUP BY asset.contract, asset.collection_name, asset.schema_name
        `;
}

function buildMarketStatsQuery(after?: number, before?: number): string {
    return `
        SELECT 
            market_contract, marketplace_name, SUM(sellers) sellers, SUM(buyers) buyers, 
            SUM(maker_volume) maker_volume, SUM(taker_volume) taker_volume 
        FROM (
            (
                SELECT market_contract, maker_marketplace marketplace_name, COUNT(DISTINCT seller) sellers, 0 buyers, SUM(price) maker_volume, 0 taker_volume
                FROM atomicmarket_stats_markets
                WHERE market_contract = $1 AND symbol = $2 
                    ${buildRangeCondition('"time"', after, before)}
                    ${getGreylistCondition('collection_name', 3, 4)}
                GROUP BY market_contract, maker_marketplace
            ) UNION ALL (
                SELECT market_contract, taker_marketplace marketplace_name, 0 sellers, COUNT(DISTINCT buyer) buyers, 0 maker_volume, SUM(price) taker_volume
                FROM atomicmarket_stats_markets
                WHERE market_contract = $1 AND symbol = $2 
                    ${buildRangeCondition('"time"', after, before)}
                    ${getGreylistCondition('collection_name', 3, 4)}
                GROUP BY market_contract, taker_marketplace
            )
        ) t1
        GROUP BY market_contract, marketplace_name
        `;
}

async function fetchSymbol(db: DB, contract: string, symbol: string): Promise<{ token_symbol: string, token_contract: string, token_precision: number }> {
    if (!symbol) {
        return null;
    }

    const query = await db.query(
        'SELECT token_symbol, token_contract, token_precision FROM atomicmarket_tokens WHERE market_contract = $1 AND token_symbol = $2',
        [contract, symbol]
    );

    if (query.rows.length === 0) {
        return null;
    }

    return query.rows[0];
}
