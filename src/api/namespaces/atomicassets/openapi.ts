export function generateOfferSchema(assetSchema: string): any {
    return {
        type: 'object',
        properties: {
            contract: {type: 'string'},
            offer_id: {type: 'string'},
            sender_name: {type: 'string'},
            recipient_name: {type: 'string'},
            memo: {type: 'string'},
            state: {type: 'integer'},

            is_sender_contract: {type: 'boolean'},
            is_recipient_contract: {type: 'boolean'},
            sender_assets: {type: 'array', items: {'$ref': '#/components/schemas/' + assetSchema}},
            recipient_assets: {type: 'array', items: {'$ref': '#/components/schemas/' + assetSchema}},

            updated_at_block: {type: 'string'},
            updated_at_time: {type: 'string'},
            created_at_block: {type: 'string'},
            created_at_time: {type: 'string'}
        }
    };
}

export function generateTransferSchema(assetSchema: string): any {
    return {
        type: 'object',
        properties: {
            contract: {type: 'string'},
            transfer_id: {type: 'string'},
            sender_name: {type: 'string'},
            recipient_name: {type: 'string'},
            memo: {type: 'string'},
            txid: {type: 'string'},

            assets: {type: 'array', items: {'$ref': '#/components/schemas/' + assetSchema}},

            created_at_block: {type: 'string'},
            created_at_time: {type: 'string'}
        }
    };
}

export const atomicassetsComponents = {
    'Asset': {
        type: 'object',
        properties: {
            contract: {type: 'string'},
            asset_id: {type: 'string'},
            owner: {type: 'string'},
            name: {type: 'string'},
            is_transferable: {type: 'boolean'},
            is_burnable: {type: 'boolean'},
            template_mint: {type: 'string'},
            original_mint: {type: 'string', nullable: true, description: 'Mint number of the asset this asset was bridged from. Null when the asset has no link, and null when the linked source asset has no mint number'},
            collection: {
                type: 'object',
                properties: {
                    collection_name: {type: 'string'},
                    name: {type: 'string'},
                    author: {type: 'string'},
                    allow_notify: {type: 'boolean'},
                    authorized_accounts: {type: 'array', items: {type: 'string'}},
                    notify_accounts: {type: 'array', items: {type: 'string'}},
                    market_fee: {type: 'number'},
                    created_at_block: {type: 'string'},
                    created_at_time: {type: 'string'}
                }
            },
            schema: {
                type: 'object',
                properties: {
                    schema_name: {type: 'string'},
                    format: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                name: {type: 'string'},
                                type: {type: 'string'},
                                mediatype: {type: 'string'},
                                info: {type: 'string'}
                            }
                        }
                    },
                    created_at_block: {type: 'string'},
                    created_at_time: {type: 'string'}
                }
            },
            template: {
                type: 'object',
                properties: {
                    template_id: {type: 'string'},
                    max_supply: {type: 'string'},
                    issued_supply: {type: 'string'},
                    is_transferable: {type: 'boolean'},
                    is_burnable: {type: 'boolean'},

                    mutable_data: {type: 'object'},
                    immutable_data: {type: 'object'},
                    data: {type: 'object'},

                    deleted_at_time: {type: 'string'},
                    deleted_at_block: {type: 'string'},

                    created_at_time: {type: 'string'},
                    created_at_block: {type: 'string'}
                }
            },

            backed_tokens: {
                type: 'array', items: {
                    type: 'object',
                    properties: {
                        token_contract: {type: 'string'},
                        token_symbol: {type: 'string'},
                        token_precision: {type: 'integer'},
                        amount: {type: 'string'}
                    }
                }
            },

            immutable_data: {type: 'object'},
            mutable_data: {type: 'object'},
            data: {type: 'object'},

            burned_by_account: {type: 'string'},
            burned_at_block: {type: 'string'},
            burned_at_time: {type: 'string'},
            updated_at_block: {type: 'string'},
            updated_at_time: {type: 'string'},
            transferred_at_block: {type: 'string'},
            transferred_at_time: {type: 'string'},
            minted_at_block: {type: 'string'},
            minted_at_time: {type: 'string'}
        }
    },
    'Collection': {
        type: 'object',
        properties: {
            contract: {type: 'string'},
            collection_name: {type: 'string'},
            name: {type: 'string'},
            author: {type: 'string'},
            allow_notify: {type: 'boolean'},
            authorized_accounts: {type: 'array', items: {type: 'string'}},
            notify_accounts: {type: 'array', items: {type: 'string'}},
            market_fee: {type: 'number'},

            new_author_name: {type: 'string'},
            new_author_date: {type: 'string'},

            data: {type: 'object'},

            created_at_block: {type: 'string'},
            created_at_time: {type: 'string'}
        }
    },
    'Schema': {
        type: 'object',
        properties: {
            contract: {type: 'string'},
            schema_name: {type: 'string'},
            format: {
                type: 'array',
                description:
                    'Field definitions. `mediatype` and `info` merge the authored descriptors with a ' +
                    'name/type heuristic, so a value here may be derived rather than stored. Where `types` ' +
                    'is present it reports what is actually on chain; this component is also referenced by ' +
                    'endpoints that return a schema without it.',
                items: {
                    type: 'object',
                    properties: {
                        name: {type: 'string'},
                        type: {type: 'string'},
                        mediatype: {type: 'string', nullable: true},
                        info: {type: 'string', nullable: true}
                    }
                }
            },
            types: {
                type: 'array',
                description:
                    'Media-type descriptors authored through `setschematyp`, exactly as stored. Returned by ' +
                    'the schema endpoints (`/schemas`, `/schemas/{collection_name}/{schema_name}`) and ' +
                    'omitted elsewhere, including the account endpoints that reference this component and ' +
                    'schemas nested inside an asset or template. Empty means the schema has none; absent ' +
                    'means this response does not report them. `setschematyp` replaces the whole array, so ' +
                    'an authoring client resubmits every entry it intends to keep.',
                items: {
                    type: 'object',
                    properties: {
                        name: {type: 'string'},
                        mediatype: {type: 'string'},
                        info: {type: 'string'}
                    }
                }
            },
            created_at_block: {type: 'string'},
            created_at_time: {type: 'string'},
            collection: {
                type: 'object',
                properties: {
                    collection_name: {type: 'string'},
                    name: {type: 'string'},
                    author: {type: 'string'},
                    allow_notify: {type: 'boolean'},
                    authorized_accounts: {type: 'array', items: {type: 'string'}},
                    notify_accounts: {type: 'array', items: {type: 'string'}},
                    market_fee: {type: 'number'},

                    created_at_block: {type: 'string'},
                    created_at_time: {type: 'string'}
                }
            },
            assets: {type: 'integer'},
        }
    },
    'Template': {
        type: 'object',
        properties: {
            contract: {type: 'string'},
            template_id: {type: 'string'},
            max_supply: {type: 'string'},
            issued_supply: {type: 'string'},
            is_transferable: {type: 'boolean'},
            is_burnable: {type: 'boolean'},

            mutable_data: {type: 'object'},
            immutable_data: {type: 'object'},
            data: {type: 'object'},

            deleted_at_time: {type: 'string'},
            deleted_at_block: {type: 'string'},

            created_at_time: {type: 'string'},
            created_at_block: {type: 'string'},

            schema: {
                type: 'object',
                properties: {
                    schema_name: {type: 'string'},
                    format: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                name: {type: 'string'},
                                type: {type: 'string'},
                                mediatype: {type: 'string'},
                                info: {type: 'string'}
                            }
                        }
                    },
                    created_at_block: {type: 'string'},
                    created_at_time: {type: 'string'}
                }
            },
            collection: {
                type: 'object',
                properties: {
                    collection_name: {type: 'string'},
                    name: {type: 'string'},
                    author: {type: 'string'},
                    allow_notify: {type: 'boolean'},
                    authorized_accounts: {type: 'array', items: {type: 'string'}},
                    notify_accounts: {type: 'array', items: {type: 'string'}},
                    market_fee: {type: 'number'},

                    created_at_block: {type: 'string'},
                    created_at_time: {type: 'string'}
                }
            }
        }
    },
    'Offer': generateOfferSchema('Asset'),
    'Transfer': generateTransferSchema('Asset')
};

export const greylistFilterParameters = [
    {
        name: 'collection_blacklist',
        in: 'query',
        description: 'Hide collections from result. Split multiple with ","',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'collection_whitelist',
        in: 'query',
        description: 'Show only results from specific collections. Split multiple with ","',
        required: false,
        schema: {type: 'string'}
    }
];

export const baseAssetFilterParameters = [
    {
        name: 'collection_name',
        in: 'query',
        description: 'Filter by collection name',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'schema_name',
        in: 'query',
        description: 'Filter by schema name',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'template_id',
        in: 'query',
        description: 'Filter by template id, `null` for assets with no template (except on /v1/prices/templates)',
        required: false,
        schema: {type: 'integer'}
    },
    {
        name: 'burned',
        in: 'query',
        description: 'Filter for burned assets',
        required: false,
        schema: {type: 'boolean'}
    },
];

export const extendedAssetFilterParameters = [
    {
        name: 'owner',
        in: 'query',
        description: 'Filter by owner',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'match',
        in: 'query',
        description: 'Search for input in asset name on template data',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'search',
        in: 'query',
        description: 'Fuzzy search for input in asset name on template data',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'match_immutable_name',
        in: 'query',
        description: 'Search for input in asset name on asset immutable data',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'match_mutable_name',
        in: 'query',
        description: 'Search for input in asset name on asset mutable data',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'is_transferable',
        in: 'query',
        description: 'Check if asset is transferable',
        required: false,
        schema: {type: 'boolean'}
    },
    {
        name: 'is_burnable',
        in: 'query',
        description: 'Check if asset is burnable',
        required: false,
        schema: {type: 'boolean'}
    },
    {
        name: 'minter',
        in: 'query',
        description: 'Filter by account that minted the asset',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'burner',
        in: 'query',
        description: 'Filter by account that burned the asset',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'initial_receiver',
        in: 'query',
        description: 'Filter by account that the asset was minted to',
        required: false,
        schema: {type: 'string'}
    },
    ...greylistFilterParameters
];

export const extendedAssetFilterParametersSpecificOwner = [
    {
        name: 'match',
        in: 'query',
        description: 'Search for input in asset name on template data',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'search',
        in: 'query',
        description: 'Fuzzy search for input in asset name on template data',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'match_immutable_name',
        in: 'query',
        description: 'Search for input in asset name on asset immutable data',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'match_mutable_name',
        in: 'query',
        description: 'Search for input in asset name on asset mutable data',
        required: false,
        schema: {type: 'string'}
    },
    {
        name: 'is_transferable',
        in: 'query',
        description: 'Check if asset is transferable',
        required: false,
        schema: {type: 'boolean'}
    },
    {
        name: 'is_burnable',
        in: 'query',
        description: 'Check if asset is burnable',
        required: false,
        schema: {type: 'boolean'}
    },
    ...greylistFilterParameters
];

export const completeAssetFilterParameters = [
    {
        name: 'only_duplicate_templates',
        in: 'query',
        description: 'Show only duplicate assets grouped by template',
        required: false,
        schema: {
            type: 'boolean'
        }
    },
    {
        name: 'has_backed_tokens',
        in: 'query',
        description: 'Show only assets that are backed by a token',
        required: false,
        schema: {
            type: 'boolean'
        }
    },
    {
        name: 'has_template_buyoffer',
        in: 'query',
        description: 'Show only assets that have a listed template buyoffer',
        required: false,
        schema: {
            type: 'boolean'
        }
    },
    {
        name: 'authorized_account',
        in: 'query',
        description: 'Filter for assets the provided account can edit. ',
        required: false,
        schema: {
            type: 'string'
        }
    },
    {
        name: 'template_whitelist',
        in: 'query',
        description: 'Filter for multiple template ids split by ",", `null` for assets with no template',
        required: false,
        schema: {
            type: 'string'
        }
    },
    {
        name: 'template_blacklist',
        in: 'query',
        description: 'Dont include specific template ids split by ",", `null` to drop assets with no template',
        required: false,
        schema: {
            type: 'string'
        }
    },
    {
        name: 'hide_templates_by_accounts',
        in: 'query',
        description: 'Dont templates that are owned by an account',
        required: false,
        schema: {
            type: 'string'
        }
    },
];

export const originalMintParameters = [
    {
        name: 'original_mint',
        in: 'query',
        description: 'Filter by the mint number of the asset this asset was bridged from',
        required: false,
        schema: {type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER}
    },
    {
        name: 'min_original_mint',
        in: 'query',
        description: 'Min original mint',
        required: false,
        schema: {type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER}
    },
    {
        name: 'max_original_mint',
        in: 'query',
        description: 'Max original mint',
        required: false,
        schema: {type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER}
    }
];

export const hideOffersParameters = [
    {
        name: 'hide_offers',
        in: 'query',
        description: 'Hide assets which are used in an offer',
        required: false,
        schema: {type: 'boolean'}
    }
];

export const atomicDataFilter =
    'You can filter the result by specific asset / template data fields.' +
    'You can add for example &template_data.rarity=common to only receive results which have an attribute "rarity" with the value "common". ' +
    'You can query specific asset data by using &immutable_data.rarity=common or &mutable_data.rarity=common .' +
    'If you want to query a non text type you need to specify it explicitly (defaults to text type) like data:bool.foil=true or data:number.id=4 or data:text.rarity=common. ' +
    'Integers which are defined greater than 32 bit (eg 64 bit) in the schema need to be queried as text.';
