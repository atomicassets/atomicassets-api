import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import supertest from 'supertest';
import sinon from 'sinon';
import RedisStore from 'rate-limit-redis';

import ConnectionManager from '../connections/manager';
import {IServerConfig} from '../types/config';
import {mergeRequestData} from './namespaces/utils';
import {QueueFullError, ResponseQueue} from './response-queue';
import {HTTPServer} from './server';

describe('Disconnected request billing', () => {
    for (const outcome of ['success', 'error', 'whitelisted']) {
        it(`preserves execution charges on disconnected ${outcome}`, async () => {
            const increment = sinon.stub(RedisStore.prototype, 'increment').resolves({
                totalHits: 1, resetTime: new Date(Date.now() + 60000),
            });
            const connection = {
                database: {createPool: () => ({})},
                redis: {ioRedis: {call: async () => 'sha'}},
                chain: {name: 'test', rpc: {get_info: () => new Promise(() => {})}},
            } as unknown as ConnectionManager;
            const config = {
                rate_limit: {interval: 60, requests: 240, bill_execution_time: true},
                peer_whitelist: outcome === 'whitelisted' ? ['127.0.0.1', '::1'] : [],
            } as IServerConfig;
            const server = new HTTPServer(config, connection);
            const now = Date.now();
            const clock = sinon.stub(Date, 'now').returns(now);
            try {
                const app = server.web.express;
                app.get('/billing', server.web.limiter, async (req, res, next) => {
                    const handler = server.web.returnAsJSON(async () => {
                        clock.returns(now + 2500);
                        res.destroyed = true;
                        if (outcome === 'error') throw new Error('query failed');
                        return [];
                    }, {args: {}} as never);
                    await handler(req, res, next);
                    res.destroyed = false;
                    res.end();
                });
                await supertest(app).get('/billing').expect(200);
                expect(increment.callCount).to.equal(outcome === 'whitelisted' ? 0 : 3);
            } finally {
                clock.restore();
                increment.restore();
                server.socket.io.close();
            }
        });
    }
});

describe('Large page queue in the server', () => {
    function connect(): ConnectionManager {
        return {
            database: {createPool: () => ({})},
            redis: {ioRedis: {call: async () => 'sha'}},
            chain: {name: 'test', rpc: {get_info: () => new Promise(() => {})}},
        } as unknown as ConnectionManager;
    }

    it('stops the start on an invalid config block', () => {
        expect(() => new HTTPServer({large_asset_pages: {active: 0, queued: 8, wait_ms: 5000}} as IServerConfig, connect()))
            .to.throw('Invalid large_asset_pages.active 0');
    });

    for (const {outcome, status, increments} of [
        {outcome: 'admitted', status: 200, increments: 3},
        {outcome: 'rejected', status: 503, increments: 1},
    ]) {
        it(`bills no queue time when a request is ${outcome}`, async () => {
            const increment = sinon.stub(RedisStore.prototype, 'increment').resolves({
                totalHits: 1, resetTime: new Date(Date.now() + 60000),
            });
            const server = new HTTPServer({
                rate_limit: {interval: 60, requests: 240, bill_execution_time: true}
            } as IServerConfig, connect());
            const now = Date.now();
            const clock = sinon.stub(Date, 'now').returns(now);
            // The wait takes 5 seconds, and the handler then runs for 2.5 seconds.
            const queue = {acquire: async () => {
                clock.returns(now + 5000);
                if (outcome === 'rejected') throw new QueueFullError();
                return () => {};
            }} as unknown as ResponseQueue;
            try {
                server.web.express.get('/queued', server.web.limiter, server.web.returnAsJSON(async (_, ctx) => {
                    await ctx.acquireResponse!(queue);
                    clock.returns(now + 7500);
                    return [];
                }, {args: {}} as never));
                await supertest(server.web.express).get('/queued').expect(status);
                expect(increment.callCount).to.equal(increments);
            } finally {
                clock.restore();
                increment.restore();
                server.socket.io.close();
            }
        });
    }

    for (const cors of [undefined, ['example\\.test$']]) {
        it(`exposes Retry-After to browsers with ${cors ? 'a restricted' : 'the default'} CORS config`, async () => {
            const server = new HTTPServer({cors} as IServerConfig, connect());
            try {
                server.web.express.get('/busy', server.web.returnAsJSON(async () => { throw new QueueFullError(); }, {args: {}} as never));
                const res = await supertest(server.web.express).get('/busy').set('Origin', 'https://example.test').expect(503);
                expect(res.headers['access-control-allow-origin']).to.equal('https://example.test');
                expect(res.headers['access-control-expose-headers']).to.equal('Retry-After');
                expect(res.headers['retry-after']).to.equal('1');
            } finally {
                server.socket.io.close();
            }
        });
    }
});

describe('WebServer request parsers', () => {
    const limit = 10 * 1024 * 1024;
    let server: HTTPServer;
    let app: express.Application;

    beforeAll(() => {
        const connection = {
            database: {createPool: () => ({})},
            redis: {ioRedis: {}},
            // Keep the health poll pending without timers or external services.
            chain: {name: 'test', rpc: {get_info: () => new Promise(() => {})}},
        } as unknown as ConnectionManager;
        server = new HTTPServer({} as IServerConfig, connection);
        app = server.web.express;
        app.set('env', 'test');
        app.post('/parser', (req, res) => res.json(mergeRequestData(req)));
        app.post('/body-size', (req, res) => res.json({bytes: Buffer.byteLength(req.body.value)}));
    });

    afterAll(() => {
        server.socket.io.close();
    });

    it('skips dispatch and serialization after disconnect', async () => {
        let closed = false;
        let calls = 0;
        let replies = 0;
        let detected = false;
        const handler = server.web.returnAsJSON(async (_, ctx) => {
            calls++;
            closed = true;
            detected = ctx.isDisconnected?.();
            return [];
        }, {args: {}} as never);
        const response = {
            get destroyed() { return closed; },
            json: () => { replies++; },
        } as unknown as express.Response;
        const request = {query: {}} as express.Request;
        await handler(request, response, () => {});
        await handler(request, response, () => {});
        expect(calls).to.equal(1);
        expect(detected).to.equal(true);
        expect(replies).to.equal(0);
    });

    it('shares serialized bytes across compressed and plain replies with the same payload', async () => {
        const sharedReply: {body?: Buffer} = {};
        let serializations = 0;
        const page = [{asset_id: '42', name: 'A'.repeat(2048) + '🎴'}];
        app.get('/shared', server.web.returnAsJSON(async (_, ctx) => {
            ctx.sharedReply = sharedReply;
            return {toJSON: () => { serializations++; return page; }};
        }, {args: {}} as never));
        const compressed = await supertest(app).get('/shared').set('Accept-Encoding', 'gzip')
            .expect('Content-Encoding', 'gzip').expect('Content-Type', /application\/json; charset=utf-8/).expect(200);
        const plain = await supertest(app).get('/shared').set('Accept-Encoding', 'identity').expect(200);
        expect(plain.body.data).to.deep.equal(page);
        expect(plain.body.success).to.equal(true);
        expect(plain.body.query_time).to.be.a('number');
        expect(compressed.body).to.deep.equal(plain.body);
        expect(serializations).to.equal(1);
    });

    it('parses JSON before merging body values over query parameters', async () => {
        const body = {value: 1.25, nested: {enabled: true}, items: ['one', 'two']};
        const res = await supertest(app).post('/parser?value=query&queryOnly=yes')
            .set('Origin', 'https://example.test')
            .send(body).expect(200);

        expect(res.body).to.deep.equal({...body, queryOnly: 'yes'});
        expect(res.headers['access-control-allow-origin']).to.equal('https://example.test');
    });

    it('keeps form bracket keys literal and repeated values as arrays (extended: false)', async () => {
        const res = await supertest(app).post('/parser?value=query&queryOnly=yes')
            .type('form').send('value=body&nested[key]=literal&item=one&item=two').expect(200);

        expect(res.body).to.deep.equal({
            value: 'body', queryOnly: 'yes', 'nested[key]': 'literal', item: ['one', 'two'],
        });
    });

    it('allows an empty request body', async () => {
        const res = await supertest(app).post('/parser?queryOnly=yes').expect(200);
        expect(res.body).to.deep.equal({queryOnly: 'yes'});
    });

    it('leaves unrecognized content types unparsed', async () => {
        const res = await supertest(app).post('/parser?queryOnly=yes')
            .type('text').send('{"value":"ignored"}').expect(200);
        expect(res.body).to.deep.equal({queryOnly: 'yes'});
    });

    for (const payload of ['{"value":', '"primitive"']) {
        it(`returns the existing HTML 400 response before CORS for invalid JSON: ${payload}`, async () => {
            const res = await supertest(app).post('/parser')
                .set('Origin', 'https://example.test')
                .type('json').send(payload).expect(400).expect('Content-Type', /text\/html/);

            expect(res.headers).to.have.property('last-modified');
            expect(res.headers).not.to.have.property('access-control-allow-origin');
            expect(res.headers).not.to.have.property('access-control-allow-headers');
        });
    }

    it('rejects an unsupported JSON charset with 415', async () => {
        await supertest(app).post('/parser')
            .set('Content-Type', 'application/json; charset=iso-8859-1')
            .send('{"value":"test"}').expect(415).expect('Content-Type', /text\/html/);
    });

    for (const type of ['json', 'form']) {
        function payload(bytes: number): string {
            // Include a multibyte character to exercise the byte limit for JSON.
            return type === 'json'
                ? '{"value":"\u00e9' + 'a'.repeat(bytes - Buffer.byteLength('{"value":"\u00e9"}')) + '"}'
                : 'value=' + 'a'.repeat(bytes - 'value='.length);
        }

        it(`accepts a ${type} body exactly at the 10MB byte limit`, async () => {
            const body = payload(limit);
            expect(Buffer.byteLength(body)).to.equal(limit);

            const res = await supertest(app).post('/body-size').type(type).send(body).expect(200);
            expect(res.body.bytes).to.equal(limit - (type === 'json' ? 12 : 6));
        });

        it(`rejects a ${type} body one byte over 10MB with the existing HTML 413 response`, async () => {
            const body = payload(limit + 1);
            expect(Buffer.byteLength(body)).to.equal(limit + 1);

            const res = await supertest(app).post('/body-size')
                .set('Origin', 'https://example.test')
                .type(type).send(body).expect(413).expect('Content-Type', /text\/html/);

            expect(res.headers).not.to.have.property('access-control-allow-origin');
        });
    }
});
