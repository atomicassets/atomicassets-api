import type { Server } from 'net';
import { createServer } from 'net';
import { afterEach, describe, expect, it } from 'vitest';
import { Redis } from 'iovalkey';
import supertest from 'supertest';

import type ConnectionManager from '../connections/manager';
import type { IServerConfig } from '../types/config';
import { HTTPServer } from './server';

/**
 * Real clients against a port that refuses and a port that accepts and never
 * answers, because the two outages reach different code in the client.
 */
describe('API without Redis', () => {
    const cleanup: (() => void)[] = [];

    afterEach(() => cleanup.splice(0).forEach(fn => fn()));

    async function silentPort(): Promise<number> {
        const listener: Server = createServer(() => undefined);
        await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
        cleanup.push(() => listener.close());

        return (listener.address() as { port: number }).port;
    }

    function start(port: number, databaseUp = true): HTTPServer {
        const ioRedis = new Redis({ host: '127.0.0.1', port });
        ioRedis.on('error', () => undefined);
        cleanup.push(() => ioRedis.disconnect());

        const server = new HTTPServer({
            rate_limit: { interval: 60, requests: 2, bill_execution_time: true }, cache_life: 10,
        } as IServerConfig, {
            database: { createPool: () => ({}) },
            databaseAlive: async () => databaseUp,
            alive: async () => false,
            redis: { ioRedis },
            chain: { name: 'test', rpc: { get_info: () => new Promise(() => undefined) } },
        } as unknown as ConnectionManager);
        cleanup.push(() => server.socket.io.close());

        server.web.express.get('/data', server.web.limiter, server.web.caching(), (_, res) => {
            res.json({ success: true });
        });

        return server;
    }

    for (const outage of ['refused', 'silent']) {
        it(`answers and still limits when the connection is ${outage}`, async () => {
            const server = start(outage === 'refused' ? 1 : await silentPort());

            for (let i = 0; i < 2; i++) {
                const began = Date.now();
                const response = await supertest(server.web.express).get('/data');

                expect(response.status).to.equal(200);
                expect(response.body).to.deep.equal({ success: true });
                expect(Date.now() - began).to.be.lessThan(2500);
            }

            await supertest(server.web.express).get('/data').expect(429);
        });
    }

    it('stays healthy without Redis and fails without the database', async () => {
        await supertest(start(1).web.express).get('/healthc').expect(200);
        await supertest(start(1, false).web.express).get('/healthc').expect(500);
    });
});
