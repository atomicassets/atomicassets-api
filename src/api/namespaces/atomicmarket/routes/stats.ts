import express from 'express';

import { AtomicMarketNamespace } from '../index';
import { HTTPServer } from '../../../server';
import { atomicassetsComponents, greylistFilterParameters } from '../../atomicassets/openapi';
import {
    dateBoundaryParameters,
    getOpenAPI3Responses,
    getPrimaryBoundaryParams,
    paginationParameters
} from '../../../docs';
import {
    getAccountStatsAction,
    getAllAccountStatsAction,
    getCollectionStatsAction,
    getAllCollectionStatsAction,
    getSchemaStatsByCollectionV1Action,
    getSchemaStatsByCollectionV2Action,
    getStatsGraphAction,
    getTemplateDepthAction,
    getMarketStatsAction, getStatsSalesAction, getTemplateStatsAction
} from '../handlers/stats';

export function statsEndpoints(core: AtomicMarketNamespace, server: HTTPServer, router: express.Router): any {
    const {caching, returnAsJSON} = server.web;

    router.all('/v1/stats/collections', caching(), returnAsJSON(getAllCollectionStatsAction, core));

    router.all('/v1/stats/collections/:collection_name', caching(), returnAsJSON(getCollectionStatsAction, core));

    router.all('/v1/stats/accounts', caching(), returnAsJSON(getAllAccountStatsAction, core));

    router.all('/v1/stats/accounts/:account', caching(), returnAsJSON(getAccountStatsAction, core));

    router.all('/v1/stats/templates', caching(), returnAsJSON(getTemplateStatsAction, core));

    router.all('/v1/stats/templates/:template_id/depth', caching(), returnAsJSON(getTemplateDepthAction, core));

    router.all('/v1/stats/schemas/:collection_name', caching(), returnAsJSON(getSchemaStatsByCollectionV1Action, core));

    router.all('/v2/stats/schemas/:collection_name', caching(), returnAsJSON(getSchemaStatsByCollectionV2Action, core));

    router.all('/v1/stats/markets', caching(), returnAsJSON(getMarketStatsAction, core));

    router.all('/v1/stats/graph', caching({factor: 60}), returnAsJSON(getStatsGraphAction, core));

    router.all('/v1/stats/sales', caching(), returnAsJSON(getStatsSalesAction, core));

    const SymbolResult = {
        type: 'object',
        properties: {
            token_contract: {type: 'string'},
            token_symbol: {type: 'string'},
            token_precision: {type: 'integer'}
        }
    };

    const DepthSide = {
        type: 'object',
        properties: {
            total: {type: 'string', description: 'Active orders across all price levels.'},
            level_count: {type: 'string', description: 'Distinct prices before sampling. Compare with levels.length to detect sampling.'},
            levels: {
                type: 'array',
                items: {
                    type: 'object',
                    properties: {
                        price: {type: 'string', description: 'Integer amount in smallest settlement token units.'},
                        count: {type: 'string', description: 'Orders at exactly this price.'},
                        cumulative_count: {type: 'string', description: 'All bids at or above this price, or asks at or below it, including skipped levels.'}
                    }
                }
            }
        }
    };

    const CollectionResult = {
        type: 'object',
        properties: {
            ...atomicassetsComponents.Collection.properties,
            listings: {type: 'string'},
            volume: {type: 'string'},
            sales: {type: 'string'}
        }
    };

    const AccountResult = {
        type: 'object',
        properties: {
            account: {type: 'string'},
            buy_volume: {type: 'string'},
            sell_volume: {type: 'string'}
        }
    };

    const SchemaResult = {
        type: 'object',
        properties: {
            schema_name: {type: 'string'},
            listings: {type: 'string'},
            volume: {type: 'string'}
        }
    };

    const SchemaV2Result = {
        type: 'object',
        properties: {
            schema_name: {type: 'string'},
            sales: {type: 'string'},
            volume: {type: 'string'},
            schema: atomicassetsComponents.Schema
        }
    };

    const TemplateResult = {
        type: 'object',
        properties: {
            template: atomicassetsComponents.Template,
            listing_count: {type: 'string', description: 'Only with include_listings: number of eligible sale listings. Bundles count once per matching template.'},
            lowest_listing_price: {
                type: 'object', nullable: true,
                description: 'Full price of the first sale in v2 ascending price order, including the whole bundle. The index can lag live exchange rates. Null when unlisted. Only with include_listings.',
                properties: {
                    amount: {type: 'string'},
                    token_precision: {type: 'integer'},
                    token_symbol: {type: 'string'},
                    token_contract: {type: 'string'}
                }
            },
            sales: {type: 'string'},
            volume: {type: 'string'}
        }
    };

    return {
        tag: {
            name: 'stats',
            description: 'Stats'
        },
        paths: {
            '/v1/stats/collections': {
                get: {
                    tags: ['stats'],
                    summary: 'Get market collections sorted by volume or listings',
                    parameters: [
                        {
                            name: 'symbol',
                            in: 'query',
                            description: 'Token Symbol',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        {
                            name: 'search',
                            in: 'query',
                            description: 'Perform a collection search',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        ...getPrimaryBoundaryParams('collection_name'),
                        ...dateBoundaryParameters,
                        ...paginationParameters,
                        ...greylistFilterParameters,
                        {
                            name: 'sort',
                            in: 'query',
                            description: 'Column to sort',
                            required: false,
                            schema: {
                                type: 'string',
                                enum: ['volume', 'listings'],
                                default: 'volume'
                            }
                        }
                    ],
                    responses: getOpenAPI3Responses([200, 500], {
                        type: 'object',
                        properties: {
                            symbol: SymbolResult,
                            results: {type: 'array', items: CollectionResult}
                        }
                    })
                }
            },
            '/v1/stats/collections/{collection_name}': {
                get: {
                    tags: ['stats'],
                    summary: 'Get market collections sorted by volume or listings',
                    parameters: [
                        {
                            name: 'collection_name',
                            in: 'path',
                            description: 'Collection Name',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        {
                            name: 'symbol',
                            in: 'query',
                            description: 'Token Symbol',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        }
                    ],
                    responses: getOpenAPI3Responses([200, 500], {
                        type: 'object',
                        properties: {
                            symbol: SymbolResult,
                            results: {type: 'array', items: CollectionResult}
                        }
                    })
                }
            },
            '/v1/stats/accounts': {
                get: {
                    tags: ['stats'],
                    summary: 'Get market collections sorted by volume or listings',
                    parameters: [
                        {
                            name: 'symbol',
                            in: 'query',
                            description: 'Token Symbol',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        {
                            name: 'collection_name',
                            in: 'query',
                            description: 'Collection Name',
                            required: false,
                            schema: {
                                type: 'string'
                            }
                        },
                        ...dateBoundaryParameters,
                        ...greylistFilterParameters,
                        ...paginationParameters,
                        {
                            name: 'sort',
                            in: 'query',
                            description: 'Column to sort',
                            required: false,
                            schema: {
                                type: 'string',
                                enum: ['buy_volume', 'sell_volume'],
                                default: 'buy_volume'
                            }
                        }
                    ],
                    responses: getOpenAPI3Responses([200, 500], {
                        type: 'object',
                        properties: {
                            symbol: SymbolResult,
                            results: {type: 'array', items: AccountResult}
                        }
                    })
                }
            },
            '/v1/stats/accounts/{account}': {
                get: {
                    tags: ['stats'],
                    summary: 'Get market collections sorted by volume or listings',
                    parameters: [
                        {
                            name: 'account',
                            in: 'path',
                            description: 'Account Name',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        {
                            name: 'symbol',
                            in: 'query',
                            description: 'Token Symbol',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        ...greylistFilterParameters
                    ],
                    responses: getOpenAPI3Responses([200, 500], {
                        type: 'object',
                        properties: {
                            symbol: SymbolResult,
                            result: {type: 'array', items: AccountResult}
                        }
                    })
                }
            },
            '/v1/stats/schemas/{collection_name}': {
                get: {
                    tags: ['stats'],
                    summary: 'Get market schemas sorted by volume or listings',
                    parameters: [
                        {
                            name: 'collection_name',
                            in: 'path',
                            description: 'Collection Name',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        {
                            name: 'symbol',
                            in: 'query',
                            description: 'Token Symbol',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        ...dateBoundaryParameters,
                        ...paginationParameters,
                        {
                            name: 'sort',
                            in: 'query',
                            description: 'Column to sort',
                            required: false,
                            schema: {
                                type: 'string',
                                enum: ['volume', 'listings'],
                                default: 'volume'
                            }
                        }
                    ],
                    responses: getOpenAPI3Responses([200, 500], {
                        type: 'object',
                        properties: {
                            symbol: SymbolResult,
                            results: {type: 'array', items: SchemaResult}
                        }
                    })
                }
            },
            '/v2/stats/schemas/{collection_name}': {
                get: {
                    tags: ['stats'],
                    summary: 'Get market schemas sorted by volume or listings',
                    parameters: [
                        {
                            name: 'collection_name',
                            in: 'path',
                            description: 'Collection Name',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        {
                            name: 'symbol',
                            in: 'query',
                            description: 'Token Symbol',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        ...dateBoundaryParameters,
                        ...paginationParameters,
                        {
                            name: 'sort',
                            in: 'query',
                            description: 'Column to sort',
                            required: false,
                            schema: {
                                type: 'string',
                                enum: ['volume', 'sales'],
                                default: 'volume'
                            }
                        }
                    ],
                    responses: getOpenAPI3Responses([200, 500], {
                        type: 'object',
                        properties: {
                            symbol: SymbolResult,
                            results: {type: 'array', items: SchemaV2Result}
                        }
                    })
                }
            },
            '/v1/stats/templates/{template_id}/depth': {
                get: {
                    tags: ['stats'],
                    summary: 'Get active template buy offers and sales by settlement price',
                    description: 'Bids descend and asks ascend from the best price. ' +
                        'Each bundle counts once at its full price. AtomicMarket 2.0.0 and later cancels a bundle listing on purchase, so bundles are left out there. ' +
                        'Asks use current converted amounts, which can differ from indexed sale order. ' +
                        'Sales listed in another currency are left out while no exchange rate exists. Empty sides have no levels and zero totals. ' +
                        'Unknown or filtered templates return an empty book. Deleted templates are excluded by default.',
                    parameters: [
                        {name: 'template_id', in: 'path', required: true, schema: {type: 'string'}, example: '906983'},
                        {name: 'symbol', in: 'query', required: true, description: 'Settlement token symbol', schema: {type: 'string'}, example: 'WAX'},
                        {
                            name: 'limit', in: 'query',
                            description: 'Maximum levels per side. Larger books are sampled evenly by rank, retaining both endpoints and full cumulative counts.',
                            schema: {type: 'integer', minimum: 2, maximum: 1000, default: 1000}
                        },
                        {name: 'collection_name', in: 'query', schema: {type: 'string'}},
                        {name: 'schema_name', in: 'query', schema: {type: 'string'}},
                        {name: 'include_deleted', in: 'query', schema: {type: 'boolean', default: false}},
                        ...greylistFilterParameters
                    ],
                    responses: {
                        ...getOpenAPI3Responses([200, 500], {
                            type: 'object',
                            properties: {
                                template_id: {type: 'string'},
                                symbol: SymbolResult,
                                bids: DepthSide,
                                asks: DepthSide,
                                spread: {type: 'string', nullable: true, description: 'Best ask minus best bid in smallest token units. Negative for crossed books and null if either side is empty.'}
                            }
                        }),
                        400: {description: 'Invalid template ID, unknown settlement symbol or invalid filter.'}
                    }
                }
            },
            '/v1/stats/templates': {
                get: {
                    tags: ['stats'],
                    summary: 'Get templates ordered by name, sales, volume, listing count or floor price',
                    description: [
                        'Time filters affect only historical sales and volume. Listing counts and floors use current eligible sales in the requested symbol.',
                        'Count ranges apply before pagination. Templates with no matching sales or listings count as zero for the corresponding range. Each minimum must be at most its maximum.',
                        'Price bounds apply to the template floor before pagination. A template listed at 10 and 12 is excluded by min_price=12. The floor uses the current settlement amount of the first sale in v2 ascending price order. Indexed order can lag exchange rates.',
                        'Filter mutable or immutable template attributes with data.<field> or template_data.<field>. Examples include data.rarity=common, template_data:text.rarity=common, data:number.level=4 and data:bool.foil=true.'
                    ].join('\n\n'),
                    parameters: [
                        {
                            name: 'symbol',
                            in: 'query',
                            description: 'Settlement token symbol, e.g. WAX',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        {
                            name: 'search',
                            in: 'query',
                            description: 'Fuzzy search by template name',
                            required: false,
                            schema: {
                                type: 'string'
                            }
                        },
                        {
                            name: 'collection_name',
                            in: 'query',
                            description: 'Comma-separated collection names',
                            required: false,
                            schema: {
                                type: 'string'
                            }
                        },
                        {
                            name: 'schema_name',
                            in: 'query',
                            description: 'Comma-separated schema names',
                            required: false,
                            schema: {
                                type: 'string'
                            }
                        },
                        {
                            name: 'match',
                            in: 'query',
                            description: 'Case-insensitive substring of the template name',
                            schema: {type: 'string'}
                        },
                        ...greylistFilterParameters,
                        {
                            name: 'include_listings',
                            in: 'query',
                            description: 'Return lowest_listing_price and the full listing_count for this symbol, including listings outside the bounds. Listing sorts and price and count filters work without these fields.',
                            schema: {type: 'boolean', default: false}
                        },
                        {
                            name: 'hide_unlisted_templates',
                            in: 'query',
                            description: 'Require a listing in this symbol when including listings, filtering by listing count or sorting by price or listing_count. Either price bound always excludes unlisted templates. Without listing or price options, any listed sale qualifies.',
                            required: false,
                            schema: {
                                type: 'boolean', default: false
                            }
                        },
                        {
                            name: 'min_sales',
                            in: 'query',
                            description: 'Inclusive minimum number of historical sales in the selected time window.',
                            schema: {type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER}
                        },
                        {
                            name: 'max_sales',
                            in: 'query',
                            description: 'Inclusive maximum number of historical sales in the selected time window.',
                            schema: {type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER}
                        },
                        {
                            name: 'min_listing_count',
                            in: 'query',
                            description: 'Inclusive minimum number of current listings in the requested symbol, independent of the time window.',
                            schema: {type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER}
                        },
                        {
                            name: 'max_listing_count',
                            in: 'query',
                            description: 'Inclusive maximum number of current listings in the requested symbol, independent of the time window.',
                            schema: {type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER}
                        },
                        {
                            name: 'min_price',
                            in: 'query',
                            description: 'Inclusive minimum template floor in decimal units of symbol (e.g. 12.5 WAX as 12.5).',
                            schema: {type: 'number', minimum: 0}
                        },
                        {
                            name: 'max_price',
                            in: 'query',
                            description: 'Inclusive maximum template floor in decimal units of symbol. Must be at least min_price.',
                            schema: {type: 'number', minimum: 0}
                        },
                        {
                            name: 'include_deleted',
                            in: 'query',
                            description: 'Include deleted templates (default: false)',
                            required: false,
                            schema: {
                                type: 'boolean', default: false
                            }
                        },
                        ...dateBoundaryParameters,
                        ...getPrimaryBoundaryParams('template_id'),
                        {
                            name: 'page',
                            in: 'query',
                            schema: {type: 'integer', minimum: 1, default: 1}
                        },
                        {
                            name: 'limit',
                            in: 'query',
                            schema: {type: 'integer', minimum: 1, maximum: 1000, default: 100}
                        },
                        {
                            name: 'sort',
                            in: 'query',
                            description: 'Name uses the displayed template name, with unnamed templates last. Unlisted templates count as zero for listing_count and sort last for price in either direction. Ties use ascending template ID.',
                            required: false,
                            schema: {
                                type: 'string',
                                enum: ['volume', 'sales', 'price', 'listing_count', 'name'],
                                default: 'volume'
                            }
                        },
                        {
                            name: 'order',
                            in: 'query',
                            description: 'Direction for all sort options, including sales and volume. For the fewest available listings first, use sort=listing_count&order=asc&hide_unlisted_templates=true.',
                            schema: {type: 'string', enum: ['asc', 'desc'], default: 'desc'}
                        }
                    ],
                    responses: getOpenAPI3Responses([200, 400, 500], {
                        type: 'object',
                        properties: {
                            symbol: SymbolResult,
                            results: {type: 'array', items: TemplateResult}
                        }
                    })
                }
            },
            '/v1/stats/graph': {
                get: {
                    tags: ['stats'],
                    summary: 'Get history of volume and',
                    parameters: [
                        {
                            name: 'symbol',
                            in: 'query',
                            description: 'Token Symbol',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        ...greylistFilterParameters
                    ],
                    responses: getOpenAPI3Responses([200, 500], {
                        type: 'object',
                        properties: {
                            symbol: SymbolResult,
                            results: {
                                type: 'array',
                                items: {
                                    type: 'object',
                                    properties: {
                                        time: {type: 'string'},
                                        volume: {type: 'string'},
                                        sales: {type: 'string'},
                                        max: {type: 'string'}
                                    }
                                }
                            }
                        }
                    })
                }
            },
            '/v1/stats/sales': {
                get: {
                    tags: ['stats'],
                    summary: 'Get total sales and volume',
                    parameters: [
                        {
                            name: 'symbol',
                            in: 'query',
                            description: 'Token Symbol',
                            required: true,
                            schema: {
                                type: 'string'
                            }
                        },
                        ...greylistFilterParameters
                    ],
                    responses: getOpenAPI3Responses([200, 500], {
                        type: 'object',
                        properties: {
                            symbol: SymbolResult,
                            results: {
                                type: 'object',
                                properties: {
                                    volume: {type: 'string'},
                                    sales: {type: 'string'}
                                }
                            }
                        }
                    })
                }
            }
        }
    };
}
