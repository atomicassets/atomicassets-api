import {AtomicMarketContext, SaleApiState} from '../index';
import {SaleState, TemplateBuyofferState} from '../../../../filler/handlers/atomicmarket';
import { buildBoundaryFilter, RequestValues } from '../../utils';
import {formatCollection, formatTemplate} from '../../atomicassets/format';
import {ApiError} from '../../../error';
import QueryBuilder from '../../../builder';
import { buildDataConditions, buildGreylistFilter } from '../../atomicassets/utils';
import {DB} from '../../../server';
import {filterQueryArgs} from '../../validation';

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

// Read eligibility and price in one snapshot. A sale may close between two pool queries.
function withTemplateListings(templates: QueryBuilder, hideUnlisted: boolean, order: string, page: number, limit: number): QueryBuilder {
    // If every template qualifies, skip earlier pages before any listing probes.
    // Otherwise preserve the sort order and stop probing at the last eligible row.
    if (hideUnlisted) templates.append('OFFSET 0');
    else templates.paginate(page, limit);
    const eligible = new QueryBuilder(`
        SELECT candidate.*, winner.sale_id, COALESCE(winner.listing_count, '0') AS listing_count
        FROM (${templates.buildString()}) candidate
        ${hideUnlisted ? 'JOIN' : 'LEFT JOIN'} LATERAL (
            SELECT listing.sale_id, count(*) OVER ()::text AS listing_count
            FROM atomicmarket_sales_filters listing
            WHERE listing.market_contract = $2 AND listing.assets_contract = $1
                AND listing.settlement_symbol = $3 AND listing.sale_state = 1
                AND listing.filter && ARRAY['t' || candidate.template_id]
                -- A join here can scan the entire sales table for each candidate template.
                AND EXISTS (
                    SELECT 1 FROM atomicmarket_sales sale
                    LEFT JOIN atomicassets_offers offer ON offer.contract = sale.assets_contract AND offer.offer_id = sale.offer_id
                    WHERE sale.market_contract = listing.market_contract AND sale.sale_id = listing.sale_id
                        AND atomicmarket_get_sale_state(sale.state, offer.state) = 1
                    OFFSET 0
                )
            ORDER BY listing.price ASC NULLS LAST, listing.sale_id
            LIMIT 1
        ) winner ON true
        ${order}
    `, templates.buildValues());
    if (hideUnlisted) eligible.paginate(page, limit);

    // Convert only the winning price on each returned row, including on later pages.
    return new QueryBuilder(`
        SELECT selected.*, CASE WHEN master.raw_price IS NULL THEN NULL ELSE
            master.price::jsonb || jsonb_build_object('amount', master.raw_price::text)
        END AS lowest_listing_price
        FROM (${eligible.buildString()}) selected
        LEFT JOIN LATERAL (
            SELECT price, raw_price FROM atomicmarket_sales_master
            WHERE market_contract = $2 AND sale_id = selected.sale_id
            LIMIT 1
        ) master ON true
        ${order}
    `, eligible.buildValues());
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
    const args = await filterQueryArgs(params, {
        symbol: {type: 'string', min: 1},

        collection_name: {type: 'list[name]'},
        schema_name: {type: 'list[name]'},
        template_id: {type: 'list[bigint]'},

        hide_unlisted_templates: {type: 'bool', default: false},
        include_deleted: {type: 'bool', default: false},
        include_listings: {type: 'bool', default: false},

        search: {type: 'string', min: 1},

        sort: {type: 'string', allowedValues: ['volume', 'sales'], default: 'volume'},
        page: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER, default: 1},
        limit: {type: 'int', min: 1, max: 1000, default: 100},

        before: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        after: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER}
    });

    const symbol = await fetchSymbol(ctx.db, ctx.coreArgs.atomicmarket_account, args.symbol);

    if (!symbol) {
        throw new ApiError('Symbol not found');
    }

    const query = new QueryBuilder(
        `
            SELECT 
                "template"."template_id", 
                COALESCE("stats"."volume", 0) "volume", 
                COALESCE("stats"."sales", 0) "sales" 
            FROM atomicassets_templates "template"
            LEFT JOIN (
                SELECT assets_contract, template_id, SUM(price) "volume", COUNT(*) "sales" 
                FROM atomicmarket_stats_prices_master "asp"
                WHERE
                    "asp".assets_contract = $1 AND "asp".market_contract = $2 AND
                    "asp".symbol = $3 ${buildRangeCondition('"asp".time', args.after, args.before)}
                GROUP BY "asp".assets_contract, "asp".template_id 
            ) "stats" ON ("stats".template_id = "template".template_id AND "stats".assets_contract = "template".contract)
        `, [ctx.coreArgs.atomicassets_account, ctx.coreArgs.atomicmarket_account, args.symbol]
    );

    query.addCondition('template.contract = $1');

    if (!args.include_deleted) {
        query.isNull('template.deleted_at_block');
    }

    await buildGreylistFilter(params, query, { collectionName: '"template".collection_name' });
    await buildBoundaryFilter(params, query, '"template".template_id', 'int', null);
    buildDataConditions(params, query, {templateTable: '"template"'});

    if (args.hide_unlisted_templates && !args.include_listings) {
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

    const order = args.sort === 'sales'
        ? 'ORDER BY sales DESC NULLS LAST, template_id ASC'
        : 'ORDER BY volume DESC NULLS LAST, template_id ASC';
    query.append(order);
    const page = args.include_listings
        ? withTemplateListings(query, args.hide_unlisted_templates, order, args.page, args.limit)
        : query.paginate(args.page, args.limit);
    const templateQuery = await ctx.db.query(page.buildString(), page.buildValues());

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
            LEFT JOIN atomicmarket_symbol_pairs pair ON pair.market_contract = sale.market_contract
                AND pair.listing_symbol = sale.listing_symbol AND pair.settlement_symbol = sale.settlement_symbol
            LEFT JOIN delphioracle_pairs oracle ON oracle.contract = pair.delphi_contract AND oracle.delphi_pair_name = pair.delphi_pair_name
            WHERE EXISTS (SELECT FROM target) AND listing.filter && ARRAY['t' || $4::text]
                AND listing.assets_contract = $1 AND listing.market_contract = $2
                AND listing.settlement_symbol = $3 AND listing.sale_state = 1
                AND atomicmarket_get_sale_state(sale.state, offer.state) = 1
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
