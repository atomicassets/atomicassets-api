import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import express from 'express';
import compression from 'compression';
import {Registry} from 'prom-client';
import {Server} from 'socket.io';
import * as http from 'http';

import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import RedisStore from 'rate-limit-redis';

import cors from 'cors';
import {Pool, QueryResult} from 'pg';

import ConnectionManager from '../connections/manager';
import {IServerConfig} from '../types/config';
import logger from '../utils/logger';
import {expressRedisCache, ExpressRedisCacheHandler} from '../utils/cache';
import {FallbackRateLimitStore} from '../utils/rate-limit-store';
import {withRedisDeadline} from '../utils/redis-deadline';
import {compileRequestWhitelist, warnIfWhitelistTrustsForwardedHeader} from '../utils/ip-whitelist';
import {eosioTimestampToDate} from '../utils/eosio';
import swagger from 'swagger-ui-express';
import {getOpenApiDescription, LogSchema} from './docs';
import {resolveTrustProxy, respondApiError} from './utils';
import {ActionHandler, ActionHandlerContext} from './actionhandler';
import {createLargePageQueue, QueueFullError, ResponseQueue} from './response-queue';
import {ApiNamespace} from './namespaces/interfaces';
import {mergeRequestData} from './namespaces/utils';
import {Send} from 'express-serve-static-core';
type GetInfoResult = any;
import { initListValidator } from './namespaces/lists';
import { HttpMetrics } from './middlewares/http-metrics';
import { MetricsCollectorHandler } from '../metrics/handler';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const packageJson: any = require(path.resolve(__dirname, '../../package.json'));

export interface DB {
    query<T = any>(queryText: string, values?: any[]): Promise<QueryResult<T>>

    fetchOne<T = any>(queryText: string, values?: any[]): Promise<T>
}

export class HTTPServer implements DB {
    readonly httpServer: http.Server;

    readonly web: WebServer;
    readonly socket: SocketServer;
    readonly docs: DocumentationServer;

    readonly database: Pool;

    // Connection/pool gauges. Served on /metrics on the API port (alongside
    // http_request_* from HttpMetrics) so a single ServiceMonitor target
    // covers both. MetricsServer on metrics_port keeps serving the same
    // metrics for legacy scrape configs.
    readonly metricsCollector: MetricsCollectorHandler;

    // Set only when the config limits large asset pages.
    readonly largeAssetPages?: ResponseQueue;

    constructor(
        readonly config: IServerConfig,
        readonly connection: ConnectionManager,
        readonly httpMetrics?: HttpMetrics,
    ) {
        this.largeAssetPages = createLargePageQueue(config.large_asset_pages);
        this.database = connection.database.createPool({
            query_timeout: config.max_query_time_ms || 10000,
            max: config.max_db_connections || 50,
            idleTimeoutMillis: 1000 * 60 * 4,
        });
        this.metricsCollector = new MetricsCollectorHandler(connection, 'api', os.hostname(), {queryPool: this.database});
        this.web = new WebServer(this);

        this.httpServer = http.createServer(this.web.express);
        this.httpServer.keepAliveTimeout = 65_000;
        this.httpServer.headersTimeout = 66_000;

        this.httpServer.on('error', (error: NodeJS.ErrnoException) => {
            logger.error(error);
        });

        this.httpServer.on('listening', () => {
            const addr = this.httpServer.address();
            const bind = typeof addr === 'string'
                ? 'pipe ' + addr
                : 'port ' + addr.port;

            logger.info('Listening on ' + bind);
        });

        this.socket = new SocketServer(this);
        this.docs = new DocumentationServer(this);

        initListValidator(this);
    }

    listen(): void {
        this.httpServer.listen(this.config.server_port || 9000, this.config.server_addr || '0.0.0.0');
    }

    async query<T = any>(queryText: string, values?: any[]): Promise<QueryResult<T>> {
        const startTime = Date.now();

        logger.debug(queryText, values);

        try {
            const result = await this.database.query(queryText, values);
            const duration = Date.now() - startTime;

            if (this.config.slow_query_threshold && duration >= this.config.slow_query_threshold) {
                logger.warn('Query took ' + duration + ' ms', {
                    queryText, values
                });
            }

            return result;
        } catch (error) {
            logger.warn('Query exception', {
                message: String(error), error, queryText, values
            });

            throw error;
        }
    }

    async fetchOne<T = any>(queryText: string, values: any[] = []): Promise<T> {
        const {rows} = await this.query(queryText, values);

        return rows[0];
    }
}

class WebServer {
    readonly express: express.Application;

    readonly limiter: express.Handler;
    readonly caching: ExpressRedisCacheHandler;

    private gitRevision?: string;

    constructor(readonly server: HTTPServer) {
        this.express = express();

        if (this.server.config.trust_proxy) {
            this.express.set('trust proxy', resolveTrustProxy(this.server.config.trust_proxy));
        }

        this.express.set('etag', false);
        this.express.set('x-powered-by', false);

        // Mount HTTP metrics early so latency and in-flight counts cover the
        // full handling time, including compression and rate-limit overhead.
        // /metrics is served on a separate port via MetricsServer, so it's
        // not in this app's request path and doesn't need to be skipped here.
        if (this.server.httpMetrics) {
            this.express.use(this.server.httpMetrics.middleware());
        }

        this.express.use(((req, res, next) => {
            res.setHeader('Last-Modified', (new Date()).toUTCString());
            if (this.gitRevision) {
                res.setHeader('X-Revision', this.gitRevision);
            }
            next();
        }));
        this.express.use(compression());

        const isWhitelisted = compileRequestWhitelist(this.server.config);
        warnIfWhitelistTrustsForwardedHeader(this.server.config);

        if (this.server.config.rate_limit) {
            const client = this.server.connection.redis.ioRedis;

            const store = new FallbackRateLimitStore(new RedisStore({
                sendCommand: (command: string, ...args: string[]): Promise<any> =>
                    withRedisDeadline(client, () => client.call(command, ...args) as Promise<any>),
                prefix: 'eosio-contract-api:' + server.connection.chain.name + ':rate-limit:'
            }));

            const keyGenerator = (req: express.Request): string => ipKeyGenerator(req.ip);

            this.limiter = rateLimit({
                windowMs: this.server.config.rate_limit.interval * 1000,
                limit: this.server.config.rate_limit.requests,

                keyGenerator, store,

                skip: (req: express.Request) => isWhitelisted(req),
                handler: (req: express.Request, res: express.Response): any => {
                    res.status(429).json({success: false, message: 'Rate limit'});
                },

                legacyHeaders: true,
                standardHeaders: true
            });

            if (this.server.config.rate_limit.bill_execution_time) {
                const limiter = this.limiter;

                this.limiter = async (req: express.Request, res: express.Response, next: express.NextFunction): Promise<void> => {
                    const requestTime = Date.now();
                    // A whitelisted caller skips the rate limiter below, so it must
                    // also skip billing here. Otherwise a slow request from a
                    // whitelisted peer still bills whatever bucket keyGenerator
                    // derives from req.ip, which is another client's bucket once
                    // trust_proxy reads req.ip from a forwarded header.
                    const billingKey = isWhitelisted(req) ? undefined : keyGenerator(req);

                    const sendFn: Send = res.send.bind(res);

                    // A disconnect skips res.send but still consumes database time.
                    let billed = false;
                    const charge = async (): Promise<void> => {
                        if (billed || billingKey === undefined) return;
                        billed = true;
                        // Time in the queue for a large page is not execution time.
                        const executionTime = Date.now() - requestTime - (res.locals.queueWaitMs ?? 0);
                        const extra = Math.ceil(executionTime / 1000) - 1;
                        for (let i = 0; i < extra; i++) {
                            await store.increment(billingKey);
                        }
                    };
                    res.locals.billExecutionTime = () => {
                        charge().catch(error => logger.warn('Execution time billing failed', error));
                    };
                    res.send = (data): express.Response => {
                        res.locals.billExecutionTime();
                        return sendFn(data) as unknown as express.Response;
                    };

                    limiter(req, res, next);
                };
            }
        }

        this.caching = expressRedisCache(
            this.server.connection.redis.ioRedis,
            'eosio-contract-api:' + this.server.connection.chain.name + ':express-cache:',
            this.server.config.cache_life || 0,
            isWhitelisted,
            this.server.config.cache_max_value_bytes
        );

        this.middleware();
        this.routes();

        this.loadGitRevision();
    }

    returnAsJSON = (handler: ActionHandler, core: ApiNamespace): express.Handler => {
        const server = this.server;

        return async (req: express.Request, res: express.Response): Promise<void> => {
            let settle: (() => void) | undefined;
            try {
                if (res.destroyed) return;
                const params = mergeRequestData(req);
                const pathParams = req.params || {};

                const ctx: ActionHandlerContext<any> = {
                    pathParams,
                    db: server,
                    coreArgs: core.args,
                    isDisconnected: () => res.destroyed,
                    acquireResponse: async queue => {
                        const queuedAt = Date.now();
                        try {
                            settle = await queue.acquire(res);
                        } finally {
                            res.locals.queueWaitMs = Date.now() - queuedAt;
                        }
                    },
                    cacheMissKey: res.locals?.cacheMissKey
                };

                const result = await handler(params, ctx);

                if (res.destroyed) return;
                if (ctx.sharedReply) {
                    // Compression can retain an entire buffer for each slow client.
                    ctx.sharedReply.body ??= Buffer.from(JSON.stringify({success: true, data: result, query_time: Date.now()}));
                    res.set('Content-Type', 'application/json; charset=utf-8').send(ctx.sharedReply.body);
                    return;
                }
                res.json({success: true, data: result, query_time: Date.now()});
            } catch (error) {
                if (res.destroyed) return;
                if (error instanceof QueueFullError) res.set('Retry-After', '1');
                respondApiError(res, error);
            } finally {
                settle?.();
                if (res.destroyed) res.locals?.billExecutionTime?.();
            }
        };
    };

    private middleware(): void {
        this.express.use(express.json({limit: '10MB'}));
        this.express.use(express.urlencoded({extended: false, limit: '10MB'}));
        // Browsers hide Retry-After from cross-origin scripts unless it is exposed.
        const exposedHeaders = ['Retry-After'];
        const publicCors = cors({origin: true, allowedHeaders: '*', exposedHeaders});
        const restrictedCors = this.server.config.cors?.length
            ? cors({origin: this.server.config.cors.map(d => new RegExp(d, 'i')), allowedHeaders: '*', exposedHeaders})
            : publicCors;

        this.express.use((req, res, next) => {
            if (req.hostname?.endsWith('.atomicassets.io')) {
                return publicCors(req, res, next);
            }
            return restrictedCors(req, res, next);
        });

        this.express.use((req, res, next) => {
            res.setHeader('Access-Control-Allow-Headers', '*');

            logger.debug(req.ip + ': ' + req.method + ' ' + req.originalUrl, req.body);

            next();
        });
    }

    private loadGitRevision(): void {
        try {
            const headRef = fs.readFileSync(`${__dirname}/../../.git/HEAD`).toString()
                .replace(/^ref: /, '').replace(/\s/g, '');
            const revision = fs.readFileSync(`${__dirname}/../../.git/${headRef}`).toString()
                .replace(/\s/g, '').substring(0, 7);
            if (revision) {
                this.gitRevision = revision;

                logger.info(`git revision ${this.gitRevision}`);
            }
        } catch (error) {
            logger.warn('Failed to load git revision', error);
        }
    }

    private routes(): void {
        const router = express.Router();

        const running = true;

        let info: GetInfoResult | undefined;

        (async (): Promise<void> => {
            while (running) {
                try {
                    info = await this.server.connection.chain.rpc.get_info();
                } catch (error) {
                    logger.warn('Failed to fetch chain info', error);
                }

                await new Promise(resolve => setTimeout(resolve, 500));
            }
        })();

        const server = this.server;

        async function buildHealthResponse(): Promise<any> {
            let databaseHealth = {status: 'INVALID', readers: <string[]>[]};

            try {
                const query = await server.connection.database.query('SELECT block_num FROM contract_readers');

                if (query.rowCount > 0) {
                    databaseHealth = {status: 'OK', readers: query.rows};
                }
            } catch (e) {
                databaseHealth = {status: 'ERROR', readers: []};
            }

            let chainHealth;

            try {
                if (!info) {
                    chainHealth = {status: 'ERROR', head_block: 0, head_time: 0};
                } else if (Date.now() - 20 * 1000 < new Date(info.head_block_time + '+0000').getTime()) {
                    chainHealth = {
                        status: 'OK',
                        head_block: info.head_block_num,
                        head_time: eosioTimestampToDate(info.head_block_time).getTime()
                    };
                } else {
                    chainHealth = {
                        status: 'ERROR',
                        head_block: info.head_block_num,
                        head_time: eosioTimestampToDate(info.head_block_time).getTime()
                    };
                }
            } catch (e) {
                chainHealth = {status: 'ERROR', head_block: 0, head_time: 0};
            }

            return {
                success: true, data: {
                    version: packageJson.version,
                    postgres: databaseHealth,
                    redis: {
                        status: server.connection.redis.ioRedis.status === 'ready' ? 'OK' : 'ERROR'
                    },
                    chain: {...chainHealth, chain_id: server.connection.chain.chainId}
                }, query_time: Date.now()
            };
        }

        router.get(['/health', '/eosio-contract-api/health'], async (_: express.Request, res: express.Response) => {
            res.json(await buildHealthResponse());
        });

        router.get(['/alive', '/eosio-contract-api/alive'], async (_: express.Request, res: express.Response) => {
            const health = await buildHealthResponse();

            if (!health.success) {
                return res.status(500).send('internal server error');
            }

            if (health.data.chain.head_time <= Date.now() - 30 * 1000) {
                return res.status(500).send('chain api behind for ' + ((Date.now() - health.data.chain.head_time) / 1000) + ' seconds');
            }

            if (health.data.redis.status !== 'OK') {
                return res.status(500).send('redis state: ' + health.data.redis.status);
            }

            if (health.data.postgres.status !== 'OK') {
                return res.status(500).send('postgres state: ' + health.data.postgres.status);
            }

            for (const reader of health.data.postgres.readers) {
                if (reader.block_num <= health.data.chain.head_block - 180) {
                    return res.status(500).send('reader behind for ' + (health.data.chain.head_block - reader.block_num) + ' blocks');
                }
            }

            return res.send('success:' + server.connection.chain.chainId);
        });

        router.get(['/healthc', '/eosio-contract-api/healthc'], async (req, res) => {
            // Redis only holds the cache and the rate limit, so losing it must
            // not take the API out of service. /health reports its state.
            if (await server.connection.databaseAlive()) {
                res.status(200).send('success');
            } else {
                res.status(500).send('error');
            }
        });

        router.get(['/timestamp', '/eosio-contract-api/timestamp'], async (_: express.Request, res: express.Response) => {
            res.json({success: true, data: Date.now(), query_time: Date.now()});
        });

        // /metrics on the API port so a single ServiceMonitor scrape covers
        // HPA inputs (http_request_*) and connection/pool gauges. Skipped by
        // HttpMetrics middleware so scrape traffic doesn't pollute the p95.
        router.get(['/metrics', '/eosio-contract-api/metrics'], async (_req, res) => {
            const collectorOutput = await server.metricsCollector.getMetrics(new Registry());
            if (server.httpMetrics) {
                const httpOutput = await server.httpMetrics.getMetrics();
                res.set('Content-Type', server.httpMetrics.contentType());
                res.send(`${collectorOutput}\n${httpOutput}`);
                return;
            }
            res.send(collectorOutput);
        });

        this.express.use(router);
    }

}

class SocketServer {
    readonly io: Server;

    constructor(readonly server: HTTPServer) {
        this.io = new Server(this.server.httpServer, {
            cors: {origin: '*'},
            allowEIO3: true,
            transports: ['websocket']
        });
    }
}

export class DocumentationServer {
    documentation: any;

    constructor(private server: HTTPServer) {
        this.documentation = {
            openapi: '3.0.0',
            info: {
                description: getOpenApiDescription(server),
                version: packageJson.version,
                title: 'EOSIO Contract API'
            },
            servers: [
                {url: 'https://' + server.config.server_name},
                {url: 'http://' + server.config.server_name}
            ],
            tags: [],
            paths: {},
            components: {
                schemas: {
                    'Log': LogSchema
                }
            }
        };
    }

    addTags(data: any[]): void {
        this.documentation.tags.push(...data);
    }

    addPaths(data: any): void {
        Object.assign(this.documentation.paths, data);
    }

    addSchemas(data: any): void {
        Object.assign(this.documentation.components.schemas, data);
    }

    render(): void {
        const router = express.Router();

        router.use('/docs', swagger.serve);
        router.get('/docs', swagger.setup(this.documentation, {
            customCss: '.topbar { display: none; }',
            customCssUrl: 'https://cdn.jsdelivr.net/npm/swagger-ui-themes@3.0.0/themes/3.x/theme-flattop.min.css'
        }));

        // The same OpenAPI 3.0 document the Swagger UI renders, as a plain JSON
        // endpoint for code generation and tooling (the UI embeds it but does
        // not expose it at a stable URL).
        router.get('/openapi.json', (_req, res) => res.json(this.documentation));

        this.server.web.express.use(router);
    }
}
