import { buildBoundaryFilter, RequestValues } from '../../utils';
import { formatSale } from '../format';
import { ApiError } from '../../../error';
import { AtomicMarketContext } from '../index';
import { applyActionGreylistFilters, getContractActionLogs } from '../../../utils';
import QueryBuilder from '../../../builder';
import {buildEffectiveMintSort, buildSaleFilter, OFFER_ASSETS_MINT_SOURCE} from '../utils';
import {buildGreylistFilter} from '../../atomicassets/utils';
import { filterQueryArgs } from '../../validation';
import { fillSales } from '../filler';

export async function getSaleAction(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    const args = await filterQueryArgs(ctx.pathParams, {
        sale_id: {type: 'bigint'},
    });

    const query = await ctx.db.query(
        'SELECT * FROM atomicmarket_sales_master WHERE market_contract = $1 AND sale_id = $2',
        [ctx.coreArgs.atomicmarket_account, args.sale_id]
    );

    if (query.rowCount === 0) {
        throw new ApiError('Sale not found', 416);
    }

    const sales = await fillSales(
        ctx.db, ctx.coreArgs.atomicassets_account, query.rows.map(formatSale)
    );

    return sales[0];
}

export async function getSaleLogsAction(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    const maxLimit = ctx.coreArgs.limits?.logs || 100;
    const args = await filterQueryArgs({...ctx.pathParams, ...params}, {
        sale_id: {type: 'bigint'},
        page: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER, default: 1},
        limit: {type: 'int', min: 1, max: maxLimit, default: Math.min(maxLimit, 100)},
        order: {type: 'string', allowedValues: ['asc', 'desc'], default: 'asc'},
        action_whitelist: {type: 'string[]', min: 1},
        action_blacklist: {type: 'string[]', min: 1},
    });

    return await getContractActionLogs(
        ctx.db, ctx.coreArgs.atomicmarket_account,
        applyActionGreylistFilters(
            ['lognewsale', 'logsalestart', 'cancelsale', 'purchasesale', 'logroyfound', 'logroytempl', 'logroyattr', 'logroydust'],
            args
        ),
        {sale_id: args.sale_id},
        (args.page - 1) * args.limit, args.limit, args.order
    );
}

export async function getSalesAction(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    const maxLimit = ctx.coreArgs.limits?.sales || 100;
    const args = await filterQueryArgs(params, {
        page: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER, default: 1},
        limit: {type: 'int', min: 1, max: maxLimit, default: Math.min(maxLimit, 100)},
        collection_name: {type: 'list[name]'},
        state: {type: 'string', min: 1},
        sort: {
            type: 'string',
            allowedValues: [
                'created', 'updated', 'sale_id', 'price',
                'template_mint', 'effective_mint', 'name',
            ],
            default: 'created'
        },
        order: {type: 'string', allowedValues: ['asc', 'desc'], default: 'desc'},
        count: {type: 'bool'}
    });

    if (args.sort === 'price') {
        throw new ApiError('Sorting by price removed in /v1/sales, use /v2/sales', 400);
    }

    const query = new QueryBuilder(`
                SELECT listing.sale_id
                FROM atomicmarket_sales listing
                    JOIN atomicassets_offers offer ON (listing.assets_contract = offer.contract AND listing.offer_id = offer.offer_id)
            `);

    if (args.sort === 'name') {
        query.appendToBase(`
            LEFT OUTER JOIN atomicassets_offers_assets offer_asset ON offer_asset.offer_id = offer.offer_id AND offer_asset.contract = offer.contract AND offer_asset.index = 1
            LEFT OUTER JOIN atomicassets_assets asset ON asset.asset_id = offer_asset.asset_id AND asset.contract = offer_asset.contract
            LEFT OUTER JOIN atomicassets_templates template ON template.contract = asset.contract AND template.template_id = asset.template_id
        `);
    }

    query.equal('listing.market_contract', ctx.coreArgs.atomicmarket_account);

    await buildSaleFilter(params, query);

    if (!args.collection_name.length) {
        await buildGreylistFilter(params, query, {collectionName: 'listing.collection_name'});
    }

    await buildBoundaryFilter(
        params, query, 'listing.sale_id', 'int',
        args.sort === 'updated' ? 'listing.updated_at_time' : 'listing.created_at_time'
    );

    // Added before the count so the count equals the rows this sort can return.
    const effectiveMintColumn = args.sort === 'effective_mint'
        ? await buildEffectiveMintSort(params, query, OFFER_ASSETS_MINT_SOURCE)
        : '';

    if (args.count) {
        const countQuery = await ctx.db.query(
            'SELECT COUNT(*) counter FROM (' + query.buildString() + ') x',
            query.buildValues()
        );

        return countQuery.rows[0].counter;
    }

    const sortMapping: {[key: string]: {column: string, nullable: boolean}}  = {
        sale_id: {column: 'listing.sale_id', nullable: false},
        created: {column: 'listing.created_at_time', nullable: false},
        updated: {column: 'listing.updated_at_time', nullable: false},
        price: {column: 'listing.final_price', nullable: true},
        template_mint: {column: 'LOWER(listing.template_mint)', nullable: true},
        effective_mint: {column: effectiveMintColumn, nullable: false},
        name: {column: '(COALESCE(template.mutable_data, \'{}\') || COALESCE(asset.mutable_data, \'{}\') || COALESCE(asset.immutable_data, \'{}\') || COALESCE(template.immutable_data, \'{}\'))->>\'name\'', nullable: true},
    };

    query.append('ORDER BY ' + sortMapping[args.sort].column + ' ' + args.order + ' ' + (sortMapping[args.sort].nullable ? 'NULLS LAST' : '') + ', listing.sale_id ASC');
    query.paginate(args.page, args.limit);

    const saleQuery = await ctx.db.query(query.buildString(), query.buildValues());

    const result = await ctx.db.query(`
            SELECT * FROM atomicmarket_sales_master m
                JOIN UNNEST($2::BIGINT[]) WITH ORDINALITY AS f(sale_id) ON m.sale_id = f.sale_id
            WHERE market_contract = $1
                AND m.sale_id = ANY($2::BIGINT[])
            ORDER BY f.ordinality`,
        [ctx.coreArgs.atomicmarket_account, saleQuery.rows.map(row => row.sale_id)]
    );

    return await fillSales(
        ctx.db, ctx.coreArgs.atomicassets_account, result.rows.map(formatSale)
    );
}

export async function getSalesCountAction(params: RequestValues, ctx: AtomicMarketContext): Promise<any> {
    return await getSalesAction({...params, count: 'true'}, ctx);
}
