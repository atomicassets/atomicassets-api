import {
    buildBoundaryFilter,
    RequestValues,
    SortColumn,
    SortColumnMapping
} from '../../utils';
import { AtomicAssetsContext } from '../index';
import QueryBuilder from '../../../builder';
import { buildAssetFilter, buildGreylistFilter, buildHideOffersFilter, hasDataFilters } from '../utils';
import { ApiError } from '../../../error';
import { applyActionGreylistFilters, getContractActionLogs } from '../../../utils';
import { filterQueryArgs, FilterValues } from '../../validation';
import { TemplateBuyofferState } from '../../../../filler/handlers/atomicmarket';

const fastCountSupportedKeys = new Set([
    'authorized_account',
    'burned',
    'collection_blacklist',
    'collection_name',
    'collection_whitelist',
    'count',
    'is_burnable',
    'is_transferable',
    'limit',
    'match',
    'order',
    'page',
    'schema_name',
    'search',
    'sort',
    'template_blacklist',
    'template_id',
    'template_whitelist',
]);

export async function buildAssetQueryCondition(
    values: FilterValues, query: QueryBuilder,
    options: { assetTable: string, templateTable?: string }
): Promise<void> {
    const args = await filterQueryArgs(values, {
        authorized_account: {type: 'name'},
        hide_templates_by_accounts: {type: 'list[name]'},

        only_duplicate_templates: {type: 'bool'},
        has_backed_tokens: {type: 'bool'},
        has_template_buyoffer: {type: 'bool'},

        template_mint: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},

        min_template_mint: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        max_template_mint: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},

        template_blacklist: {type: 'list[id]'},
        template_whitelist: {type: 'list[id]'}
    });

    if (args.authorized_account) {
        query.addCondition(
            'EXISTS(' +
            'SELECT * FROM atomicassets_collections collection ' +
            'WHERE collection.collection_name = ' + options.assetTable + '.collection_name AND collection.contract = ' + options.assetTable + '.contract ' +
            'AND ' + query.addVariable(args.authorized_account) + ' = ANY(collection.authorized_accounts)' +
            ')'
        );
    }

    if (args.hide_templates_by_accounts.length) {
        query.addCondition(
            'NOT EXISTS(' +
            'SELECT * FROM atomicassets_assets asset2 ' +
            'WHERE asset2.template_id = ' + options.assetTable + '.template_id AND asset2.contract = ' + options.assetTable + '.contract ' +
            'AND asset2.owner = ANY(' + query.addVariable(args.hide_templates_by_accounts) + ')' +
            ')'
        );
    }

    if (args.only_duplicate_templates) {
        query.addCondition(
            'EXISTS (' +
            'SELECT * FROM atomicassets_assets inner_asset ' +
            'WHERE inner_asset.contract = asset.contract AND inner_asset.template_id = ' + options.assetTable + '.template_id ' +
            'AND inner_asset.asset_id < ' + options.assetTable + '.asset_id AND inner_asset.owner = ' + options.assetTable + '.owner' +
            ') AND ' + options.assetTable + '.template_id IS NOT NULL'
        );
    }

    if (typeof args.has_backed_tokens === 'boolean') {
        if (args.has_backed_tokens) {
            query.addCondition('EXISTS (' +
                'SELECT * FROM atomicassets_assets_backed_tokens token ' +
                'WHERE ' + options.assetTable + '.contract = token.contract AND ' + options.assetTable + '.asset_id = token.asset_id' +
                ')');
        } else {
            query.addCondition('NOT EXISTS (' +
                'SELECT * FROM atomicassets_assets_backed_tokens token ' +
                'WHERE ' + options.assetTable + '.contract = token.contract AND ' + options.assetTable + '.asset_id = token.asset_id' +
                ')');
        }
    }

    if (typeof args.has_template_buyoffer === 'boolean') {
        if (args.has_template_buyoffer) {
            query.addCondition('EXISTS (' +
                'SELECT * FROM atomicmarket_template_buyoffers t_buyoffer ' +
                'WHERE ' + options.assetTable + '.contract = t_buyoffer.assets_contract ' +
                'AND ' + options.assetTable + '.template_id = t_buyoffer.template_id ' +
                'AND t_buyoffer.state = ' + TemplateBuyofferState.LISTED +
                ')');
        } else {
            query.addCondition('NOT EXISTS (' +
                'SELECT * FROM atomicmarket_template_buyoffers t_buyoffer ' +
                'WHERE ' + options.assetTable + '.contract = t_buyoffer.assets_contract ' +
                'AND ' + options.assetTable + '.template_id = t_buyoffer.template_id ' +
                'AND t_buyoffer.state = ' + TemplateBuyofferState.LISTED +
                ')');
        }
    }

    await buildHideOffersFilter(values, query, options.assetTable);

    if (args.template_mint) {
        query.equal(options.assetTable + '.template_mint', args.template_mint);
    }

    if (args.min_template_mint && args.min_template_mint > 1) {
        const condition = options.assetTable + '.template_mint >= ' + query.addVariable(args.min_template_mint);

        query.addCondition('(' + condition + ')');
    }

    if (args.max_template_mint) {
        const condition = options.assetTable + '.template_mint <= ' + query.addVariable(args.max_template_mint)
            + ' OR ' + options.assetTable + '.template_id IS NULL';

        query.addCondition('(' + condition + ')');
    }

    await buildAssetFilter(values, query, {assetTable: options.assetTable, templateTable: options.templateTable});
    await buildGreylistFilter(values, query, {collectionName: options.assetTable + '.collection_name'});

    if (args.template_blacklist.includes('null')) {
        query.notManyOrNull(options.assetTable + '.template_id', args.template_blacklist);
    } else if (args.template_blacklist.length) {
        query.notMany(`COALESCE(${options.assetTable}.template_id, 9223372036854775807)`, args.template_blacklist);
    }

    if (args.template_whitelist.length) {
        query.equalManyOrNull(options.assetTable + '.template_id', args.template_whitelist);
    }
}

function canUseFastCount(values: RequestValues): boolean {
    return Object.keys(values).every(key => {
        if (key.startsWith('data.') || key.startsWith('data:')) {
            return false;
        }

        if (key.startsWith('template_data.') || key.startsWith('template_data:')) {
            return false;
        }

        if (key.startsWith('immutable_data.') || key.startsWith('immutable_data:')) {
            return false;
        }

        if (key.startsWith('mutable_data.') || key.startsWith('mutable_data:')) {
            return false;
        }

        return fastCountSupportedKeys.has(key);
    });
}

async function getFastAssetsCount(values: RequestValues, ctx: AtomicAssetsContext): Promise<string | null> {
    if (!canUseFastCount(values)) {
        return null;
    }

    const args = await filterQueryArgs(values, {
        authorized_account: {type: 'name'},
        burned: {type: 'bool'},
        collection_name: {type: 'list[name]'},
        schema_name: {type: 'list[name]'},
        template_blacklist: {type: 'list[id]'},
        template_id: {type: 'list[id]'},
        template_whitelist: {type: 'list[id]'},
        is_transferable: {type: 'bool'},
        is_burnable: {type: 'bool'},
    });

    // Aggregate zero represents a NULL template, which must not match a
    // numeric zero ID. The id filters return the canonical decimal, so every
    // spelling of zero in the expanded lists arrives as '0'.
    if ([...args.template_id, ...args.template_whitelist].includes('0')) {
        return null;
    }

    // The aggregate stores a NULL template as zero, which a list cannot mix
    // with template IDs. Only a lone 'null' template_id has a mapping below.
    const nullTemplateLists = [args.template_whitelist, args.template_blacklist];
    if (args.template_id.length > 1) {
        nullTemplateLists.push(args.template_id);
    }
    if (nullTemplateLists.some(list => list.includes('null'))) {
        return null;
    }

    const needsTemplateJoin = typeof args.is_transferable === 'boolean'
        || typeof args.is_burnable === 'boolean'
        || (typeof values.match === 'string' && values.match.length > 0)
        || (typeof values.search === 'string' && values.search.length > 0);

    const countColumn = args.burned === true ? 'ac.burned' : args.burned === false ? 'ac.owned' : 'ac.assets';

    const query = new QueryBuilder(`
        SELECT COALESCE(SUM(${countColumn}), 0)::BIGINT counter
        FROM atomicassets_asset_counts ac
        ${needsTemplateJoin ? `LEFT JOIN atomicassets_templates template
            ON ac.contract = template.contract
            AND NULLIF(ac.template_id, 0) = template.template_id` : ''}
    `);

    query.equal('ac.contract', ctx.coreArgs.atomicassets_account);

    if (args.collection_name.length) {
        query.equalMany('ac.collection_name', args.collection_name);
    }

    if (args.schema_name.length) {
        query.equalMany('ac.schema_name', args.schema_name);
    }

    if (args.authorized_account) {
        query.addCondition(
            'EXISTS(' +
            'SELECT * FROM atomicassets_collections collection ' +
            'WHERE collection.collection_name = ac.collection_name AND collection.contract = ac.contract ' +
            'AND ' + query.addVariable(args.authorized_account) + ' = ANY(collection.authorized_accounts)' +
            ')'
        );
    }

    if (args.template_id.length) {
        if (args.template_id.length === 1 && args.template_id[0] === 'null') {
            query.equal('ac.template_id', 0);
        } else {
            query.equalMany('ac.template_id', args.template_id);
        }
    }

    if (args.template_blacklist.length) {
        query.notMany('CASE WHEN ac.template_id = 0 THEN 9223372036854775807 ELSE ac.template_id END', args.template_blacklist);
    }

    if (args.template_whitelist.length) {
        query.equalMany('ac.template_id', args.template_whitelist);
    }

    if (typeof args.is_transferable === 'boolean') {
        if (args.is_transferable) {
            query.addCondition('template.transferable IS DISTINCT FROM FALSE');
        } else {
            query.addCondition('template.transferable = FALSE');
        }
    }

    if (typeof args.is_burnable === 'boolean') {
        if (args.is_burnable) {
            query.addCondition('template.burnable IS DISTINCT FROM FALSE');
        } else {
            query.addCondition('template.burnable = FALSE');
        }
    }

    if (typeof values.match === 'string' && values.match.length > 0) {
        const matchParam = query.addVariable('%' + query.escapeLikeVariable(values.match) + '%');
        query.addCondition(
            `(template.immutable_data->>'name') ILIKE ${matchParam} OR (template.mutable_data->>'name') ILIKE ${matchParam}`
        );
    }

    if (typeof values.search === 'string' && values.search.length > 0) {
        const searchParam = query.addVariable('%' + query.escapeLikeVariable(values.search) + '%');
        query.addCondition(
            `${searchParam}::TEXT <% (template.immutable_data->>'name') OR ${searchParam}::TEXT <% (template.mutable_data->>'name')`
        );
    }

    await buildGreylistFilter(values, query, {collectionName: 'ac.collection_name'});

    const {rows: [row]} = await ctx.db.query(query.buildString(), query.buildValues());
    return row.counter;
}

export async function getRawAssetsAction(
    values: RequestValues,
    ctx: AtomicAssetsContext,
    options?: {extraTables: string, extraSort: SortColumnMapping}): Promise<Array<number> | string> {
    const {search, match, ...params} = values;
    const maxLimit = ctx.coreArgs.limits?.assets || 1000;
    const args = await filterQueryArgs(params, {
        page: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER, default: 1},
        limit: {type: 'int', min: 1, max: maxLimit, default: Math.min(maxLimit, 100)},
        sort: {type: 'string', min: 1},
        order: {type: 'string', allowedValues: ['asc', 'desc'], default: 'desc'},

        count: {type: 'bool'},

        original_mint: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        min_original_mint: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER},
        max_original_mint: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER}
    });

    // Eligible counts use aggregate totals before the listing query is built,
    // avoiding asset scans and template preselection work on this path.
    //
    // Opt-in, not opt-out. The fast path makes atomicassets_asset_counts
    // authoritative for a public count, and that table has drifted before:
    // src/scripts/recount-asset-counts.ts exists to repair it and migration
    // 1.3.27 added a unique index to stop a restore or an aggregation race
    // duplicating its rows. The trigger and the ten-minute job keep the sum
    // exact for ordinary writes and for fork rollback, so drift enters only
    // through a restore, an import, a trigger disabled during maintenance or a
    // bug. Those paths leave no signal, and a wrong total here is served to
    // every caller with no error and no log line. Defaulting off makes taking
    // the fast path a decision an operator can validate against the raw count
    // on their own data first.
    if (args.count && ctx.coreArgs.enable_fast_asset_counts === true && !options?.extraTables
        && args.sort !== 'original_mint') {
        const fastCount = await getFastAssetsCount(values, ctx);

        if (fastCount !== null) {
            return fastCount;
        }
    }

    // The LEFT JOIN to atomicassets_templates is only needed when a parameter
    // actually consumes template columns (sort by template-derived name, the
    // is_transferable/is_burnable flags carried on the template, or any
    // data:* / template_data:* filter that compares against the template's
    // data columns). Skipping it otherwise lets the planner use the
    // composite (contract, minted_at_time) index on assets_count-shape
    // queries; in production the count plan dropped from ~11.5M to ~2.7M
    // (Parallel Index Only Scan) when the join was removed.
    //
    // Count requests short-circuit at the `if (args.count) { ... return }`
    // branch later in this function, before any ORDER BY is applied, so
    // `sort === 'name'` never actually consumes a template column on the
    // count path - gate it on `!args.count` so `/assets/_count?sort=name`
    // also benefits on the raw COUNT(*) fallback.
    const needsTemplateJoin = (!args.count && args.sort === 'name')
        || params.is_transferable !== undefined
        || params.is_burnable !== undefined
        || Object.keys(params).some(key =>
            key.startsWith('data:') || key.startsWith('data.')
            || key.startsWith('template_data:') || key.startsWith('template_data.')
        );

    // Only a request that reads the original mint joins the link table, so
    // every other request plans without it.
    const needsOriginalMintJoin = args.sort === 'original_mint'
        || args.original_mint !== undefined
        || args.min_original_mint !== undefined
        || args.max_original_mint !== undefined;

    const query = new QueryBuilder(
        'SELECT asset.asset_id FROM atomicassets_assets asset' +
        (needsTemplateJoin
            ? ' LEFT JOIN atomicassets_templates "template" ON (' +
              'asset.contract = template.contract AND asset.template_id = template.template_id' +
              ') '
            : ' ') +
        (needsOriginalMintJoin
            ? 'LEFT JOIN atomicassets_original_mints original_link ON (' +
              'original_link.contract = asset.contract AND original_link.asset_id = asset.asset_id' +
              ') '
            : '')
    );
    if (options?.extraTables) {
        query.appendToBase(options.extraTables);
    }

    query.equal('asset.contract', ctx.coreArgs.atomicassets_account);

    // The sort lists only assets that have an original mint, so the planner can
    // drive from the link table's (contract, original_mint) index. The count
    // applies the same condition and equals the number of rows the list returns.
    if (args.sort === 'original_mint') {
        query.addCondition('original_link.original_mint IS NOT NULL');
    }

    if (args.original_mint !== undefined) {
        query.equal('original_link.original_mint', args.original_mint);
    }

    if (args.min_original_mint !== undefined) {
        query.addCondition('original_link.original_mint >= ' + query.addVariable(args.min_original_mint));
    }

    if (args.max_original_mint !== undefined) {
        query.addCondition('original_link.original_mint <= ' + query.addVariable(args.max_original_mint));
    }

    await buildAssetQueryCondition(params, query, {
        assetTable: '"asset"',
        templateTable: needsTemplateJoin ? '"template"' : undefined,
    });
    await buildBoundaryFilter(
        params, query, 'asset.asset_id', 'int',
        args.sort === 'updated' ? 'asset.updated_at_time' : 'asset.minted_at_time'
    );

    const hasStrongTemplateFilter = await addTemplateFilter(query, ctx, match, search);

    if (args.count) {
        const countQuery = await ctx.db.query(
            'SELECT COUNT(*) counter FROM (' + query.buildString() + ') x',
            query.buildValues()
        );

        return countQuery.rows[0].counter;
    }

    let sorting: SortColumn;

    if (args.sort) {
        const sortColumnMapping: SortColumnMapping = {
            asset_id: {column: 'asset.asset_id', nullable: false, numericIndex: true},
            updated: {column: 'asset.updated_at_time', nullable: false, numericIndex: true},
            transferred: {column: 'asset.transferred_at_time', nullable: false, numericIndex: true},
            minted: {column: 'asset.asset_id', nullable: false, numericIndex: true},
            template_mint: {column: 'asset.template_mint', nullable: true, numericIndex: true},
            // The IS NOT NULL condition always accompanies this sort, so no NULLS LAST
            // is needed and a backward scan of the link index can supply the order.
            // numericIndex stays false so the guard below never adds + 1 to this sort.
            original_mint: {column: 'original_link.original_mint', nullable: false, numericIndex: false},
            name: {column: '(COALESCE(template.mutable_data, \'{}\') || COALESCE(asset.mutable_data, \'{}\') || COALESCE(asset.immutable_data, \'{}\') || COALESCE(template.immutable_data, \'{}\'))->>\'name\'', nullable: true, numericIndex: false},
            ...options?.extraSort,
        };

        sorting = sortColumnMapping[args.sort];
    }

    if (!sorting) {
        sorting = {column: 'asset.asset_id', nullable: false, numericIndex: true};
    }

    // Refined index usage logic to fix timeout issues on simple queries
    const hasComplexFilters = hasDataFilters(params); // JSONB searches are expensive
    const hasBroadTemplateSearch = hasStrongTemplateFilter; // Broad template matches
    
    // Highly selective filters that should always use indexes (even with other filters)
    const hasHighlySelectiveFilter = params.owner || params.asset_id;
    
    // An original mint filter under another sort lets the planner walk that sort's index and
    // probe the link table per row, which runs long when few assets are linked. The + 1 form
    // makes the bounded match set from the link table drive the plan, so it applies here
    // even with a collection filter.
    const hasOriginalMintFilterUnderOtherSort = args.sort !== 'original_mint'
        && (args.original_mint !== undefined || args.min_original_mint !== undefined || args.max_original_mint !== undefined);

    // Simple collection query without complex operations can use index efficiently
    const isSimpleCollectionQuery = params.collection_name && !hasComplexFilters && !hasBroadTemplateSearch
        && !hasOriginalMintFilterUnderOtherSort;
    
    // Large OFFSET pagination requires index usage (sorting + skipping in memory is extremely slow)
    const offset = (args.page - 1) * args.limit;
    const hasLargeOffset = offset > 1000;
    
    // Only disable index for complex operations, unless we have highly selective filters or large offset
    const ignoreIndex = (hasBroadTemplateSearch || hasComplexFilters || hasOriginalMintFilterUnderOtherSort)
        && !hasHighlySelectiveFilter
        && !isSimpleCollectionQuery
        && !hasLargeOffset
        && sorting.numericIndex;

    query.append('ORDER BY ' + sorting.column + (ignoreIndex ? ' + 1 ' : ' ') + args.order + ' ' + (sorting.nullable ? 'NULLS LAST' : '') + ', asset.asset_id ASC');
    query.paginate(args.page, args.limit);

    const result = await ctx.db.query(query.buildString(), query.buildValues());
    return result.rows.map((row: any) => row.asset_id);
}

async function addTemplateFilter(query: QueryBuilder, ctx: AtomicAssetsContext, match?: string, search?: string): Promise<boolean> {
    const templateFilters = [];
    const sqlParams = [ctx.coreArgs.atomicassets_account];

    // A template names itself in whichever data column its collection uses, so
    // both filters read the mutable name alongside the immutable one. Each arm
    // stays a plain expression over one column, so each is served by the
    // trigram GIST index on that column's extracted name. Postgres builds a
    // BitmapOr only when every arm is indexable, so leaving one arm unindexed
    // would cost a sequential scan of the whole templates table.
    if (typeof match === 'string' && match.length > 0) {
        const matchParam = sqlParams.push('%' + query.escapeLikeVariable(match) + '%');

        templateFilters.push(
            `((immutable_data->>'name') ILIKE $${matchParam} OR (mutable_data->>'name') ILIKE $${matchParam})`
        );
    }

    if (typeof search === 'string' && search.length > 0) {
        const searchParam = sqlParams.push('%' + query.escapeLikeVariable(search) + '%');

        templateFilters.push(
            `($${searchParam}::TEXT <% (immutable_data->>'name') OR $${searchParam}::TEXT <% (mutable_data->>'name'))`
        );
    }

    if (!templateFilters.length) {
        return false;
    }

    const sql = `
        WITH templates AS (
            SELECT template_id
            FROM atomicassets_templates
            WHERE contract = $1
                AND ${templateFilters.join(' AND ')}
        )
        SELECT ARRAY_AGG(DISTINCT templates.template_id) template_id, COALESCE(SUM(ac.assets), 0)::INT assets
        FROM templates
            LEFT OUTER JOIN atomicassets_asset_counts ac ON ac.contract = $1 AND templates.template_id = ac.template_id
    `;

    const {rows: [row]} = await ctx.db.query(sql, sqlParams);

    if (row.template_id?.length) {
        query.equalMany('asset.template_id', row.template_id);
    } else {
        query.addCondition('FALSE');
    }

    return row.assets <= 1_100_000;
}

export async function getAssetsCountAction(params: RequestValues, ctx: AtomicAssetsContext): Promise<any> {
    return getRawAssetsAction({...params, count: 'true'}, ctx);
}

export async function getAssetStatsAction(params: RequestValues, ctx: AtomicAssetsContext): Promise<any> {
    const args = await filterQueryArgs(ctx.pathParams, {
        asset_id: {type: 'bigint'},
    });

    const assetQuery = await ctx.db.query(
        'SELECT * FROM atomicassets_assets WHERE contract = $1 AND asset_id = $2',
        [ctx.coreArgs.atomicassets_account, args.asset_id]
    );

    if (assetQuery.rowCount === 0) {
        throw new ApiError('Asset not found', 416);
    }

    const asset = assetQuery.rows[0];

    const query = await ctx.db.query(
        'SELECT COUNT(*) template_mint FROM atomicassets_assets WHERE contract = $1 AND asset_id <= $2 AND template_id = $3 AND schema_name = $4 AND collection_name = $5',
        [ctx.coreArgs.atomicassets_account, asset.asset_id, asset.template_id, asset.schema_name, asset.collection_name]
    );

    return {...query.rows[0], original: await getOriginalMintStats(ctx, asset.asset_id)};
}

// Group totals of the SimpleAssets card an asset was bridged from, or null
// when the asset has no link, the source asset carries no group, or the
// filler has no SimpleAssets tables or no link table. circulation counts every unburned asset
// in the group whichever side of the bridge holds it, so a bridged card counts
// once.
async function getOriginalMintStats(ctx: AtomicAssetsContext, assetId: string): Promise<{
    mint: string | null, total_ever: string, circulation: string, burned: string
} | null> {
    const {rows: [tables]} = await ctx.db.query(
        'SELECT to_regclass(\'atomicassets_original_mints\') IS NOT NULL ' +
        'AND to_regclass(\'simpleassets_assets\') IS NOT NULL ' +
        'AND to_regclass(\'simpleassets_card_totals\') IS NOT NULL AS present'
    );

    if (!tables.present) {
        return null;
    }

    const {rows: [stats]} = await ctx.db.query(
        'SELECT link.original_mint::text AS mint, totals.total_ever::text AS total_ever, ' +
        'circulation.count::text AS circulation, ' +
        'GREATEST(0, totals.total_ever - circulation.count)::text AS burned ' +
        'FROM atomicassets_original_mints link ' +
        'JOIN simpleassets_assets source ON (source.contract = link.original_contract AND source.asset_id = link.original_asset_id) ' +
        'JOIN simpleassets_card_totals totals ON (' +
        'totals.contract = source.contract AND totals.author = source.author AND totals.mint_group = source.mint_group' +
        ') ' +
        'CROSS JOIN LATERAL (' +
        'SELECT COUNT(*) AS count FROM simpleassets_assets member ' +
        'WHERE member.contract = source.contract AND member.author = source.author ' +
        'AND member.mint_group = source.mint_group AND member.owner IS NOT NULL' +
        ') circulation ' +
        'WHERE link.contract = $1 AND link.asset_id = $2',
        [ctx.coreArgs.atomicassets_account, assetId]
    );

    return stats ?? null;
}

export async function getAssetLogsAction(params: RequestValues, ctx: AtomicAssetsContext): Promise<any> {
    const maxLimit = ctx.coreArgs.limits?.logs || 100;
    const args = await filterQueryArgs({...ctx.pathParams, ...params}, {
        asset_id: {type: 'bigint'},
        page: {type: 'int', min: 1, max: Number.MAX_SAFE_INTEGER, default: 1},
        limit: {type: 'int', min: 1, max: maxLimit, default: Math.min(maxLimit, 100)},
        order: {type: 'string', allowedValues: ['asc', 'desc'], default: 'asc'},
        action_whitelist: {type: 'string[]', min: 1},
        action_blacklist: {type: 'string[]', min: 1},
    });

    return await getContractActionLogs(
        ctx.db, ctx.coreArgs.atomicassets_account,
        applyActionGreylistFilters(['logmint', 'logburnasset', 'logbackasset', 'logsetdata', 'logrampayer'], args),
        {asset_id: args.asset_id},
        (args.page - 1) * args.limit, args.limit, args.order
    );
}
