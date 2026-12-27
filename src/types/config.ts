export interface IConnectionsConfig {
    postgres: {
        host: string,
        port: number,
        user: string,
        password: string,
        database: string
    };
    redis: {
        host: string,
        port: number,
        username?: string,
        password?: string,
        tls?: {
            rejectUnauthorized?: boolean
        }
    };
    chain: {
        name: string,
        chain_id: string,
        http: string,
        ship: string
    };
}

export interface ILargeAssetPagesConfig {
    // pages served at the same time, at least 1
    active: number;
    // requests that may wait for a slot; 0 rejects at once
    queued: number;
    // longest wait for a slot, and longest hold of a slot after the handler ends, at least 1
    wait_ms: number;
}

export interface IServerConfig {
    provider_name: string;
    provider_url: string;

    server_addr: string;
    server_name: string;
    server_port: number;

    cache_life: number;
    // Max response size (bytes) the express cache will SET in Valkey. Larger responses
    // are served uncached (Valkey is single-threaded; a huge SET blocks every client).
    // Optional; defaults to 2_000_000 (2 MB). Raise it if your Valkey can take it.
    cache_max_value_bytes?: number;
    // true = trust one hop; numbers, named subnets and CIDR lists pass through
    // to Express's 'trust proxy' (use a CIDR list when behind Cloudflare so
    // req.ip resolves to the real client, not the CF edge)
    trust_proxy: boolean | number | string | string[];

    rate_limit?: {
        interval: number,
        requests: number,
        bill_execution_time?: boolean
    };

    // Optional limit on concurrent /atomicassets/v1/assets pages above 100 rows, per process. Requests
    // over the limit wait, then get a 503. Without the block nothing waits.
    large_asset_pages?: ILargeAssetPagesConfig;

    // exact addresses or CIDR ranges; a listed client skips the rate limit and the response cache.
    // ip_whitelist matches req.ip, which follows trust_proxy and may come from a forwarded header;
    // peer_whitelist matches the TCP peer address of the connection, which no header can alter
    ip_whitelist: string[];
    peer_whitelist?: string[];
    cors?: string[];
    slow_query_threshold: number;

    max_query_time_ms: number;
    max_db_connections: number;

    namespaces: INamespaceConfig[];

    metrics_port?: number;
}

interface IAssetsLimitsConfig {
    accounts?: number;
    assets?: number;
    assets_accounts?: number;
    burns?: number;
    collections?: number;
    offers?: number;
    schemas?: number;
    templates?: number;
    transfers?: number;
    logs?: number;
}


interface IMarketLimitsConfig {
    auctions?: number;
    buyoffers?: number;
    prices_templates?: number;
    sales?: number;
    sales_templates?: number;
    sales_v2?: number;
    logs?: number;
}

interface IToolsLimitsConfig {
    links?: number;
    logs?: number;
}

export interface INamespaceConfig {
    name: string;
    path: string;
    args: {
        [key: string]: any,
        limits?: ILimits
    };
}

export type ILimits = IAssetsLimitsConfig & IMarketLimitsConfig & IToolsLimitsConfig & Record<string, number>

export interface IReaderConfig {
    name: string;

    server_addr: string;
    server_port: number;

    start_block: number;
    stop_block: number;
    irreversible_only: boolean;

    ship_prefetch_blocks: number;
    ship_min_block_confirmation: number;
    ship_ds_queue_size: number;
    /**
     * Soft ceiling for the SHIP-side blocks queue. When the queue is at or
     * above this size, the reader stops acking blocks so SHIP backs off
     * (W2.2). Optional - when unset or 0, ack semantics are unchanged.
     */
    ship_max_blocks_queue?: number;

    db_group_blocks: number;

    ds_ship_threads: number;

    delete_data: boolean;

    modules?: string[],
    contracts: IContractConfig[];

    list_polls?: IListPollConfig[]
}

export interface IContractConfig {
    handler: string;

    args: any;
}

export interface IListPollConfig {
    url: string
    api_key: string
    frequency?: number
}
