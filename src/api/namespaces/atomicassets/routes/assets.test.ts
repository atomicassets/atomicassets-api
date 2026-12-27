import { describe, expect, it } from 'vitest';
import sinon from 'sinon';
import express from 'express';
import supertest from 'supertest';
import {EventEmitter} from 'events';
import ConnectionManager from '../../../../connections/manager';
import {IServerConfig} from '../../../../types/config';
import {HTTPServer} from '../../../server';
import {AtomicAssetsContext, AtomicAssetsNamespace} from '../index';
import {ResponseQueue} from '../../../response-queue';
import {AssetApi} from './assets';

function setup(counter = '3', enabled = true, assets = [{asset_id: '42'}]) {
    const query = sinon.stub().callsFake(async (sql: string) => {
        if (/SELECT COUNT\(\*\)|COALESCE\(SUM\(/.test(sql)) {
            return {rows: [{counter}], rowCount: 1};
        }
        return {rows: assets, rowCount: assets.length};
    });
    const db = {query};
    const args = {atomicassets_account: 'aatest', enable_fast_asset_counts: enabled};
    const ctx = {db, coreArgs: args, pathParams: {}} as unknown as AtomicAssetsContext;
    const formatter = sinon.spy((row: {asset_id: string}) => ({...row, formatted: true}));
    const hook = sinon.stub().callsFake(async (_db, _contract, rows) => rows);
    const api = new AssetApi(
        {args} as AtomicAssetsNamespace, db as unknown as HTTPServer,
        'Asset', 'atomicassets_assets_master', formatter, hook
    );
    return {api, ctx, query, formatter, hook};
}

describe('AtomicAssets listing count responses', () => {
    it('rejects excess large pages without caching and serves small pages during overload', async () => {
        const redis = {get: sinon.stub().resolves(null), set: sinon.stub().resolves(), expire: sinon.stub().resolves()};
        const connection = {
            database: {createPool: () => ({})},
            redis: {ioRedis: redis},
            chain: {name: 'test', rpc: {get_info: () => new Promise(() => {})}}
        } as unknown as ConnectionManager;
        const server = new HTTPServer({
            cache_life: 2, large_asset_pages: {active: 2, queued: 8, wait_ms: 5000}
        } as IServerConfig, connection);
        const rows = Array.from({length: 101}, (_, i) => ({asset_id: String(i + 1)}));
        const {ctx, query, formatter} = setup('0', true, rows);
        sinon.stub(server, 'query').callsFake(query);
        const api = new AssetApi({args: ctx.coreArgs} as AtomicAssetsNamespace,
            server, 'Asset', 'atomicassets_assets_master', formatter);
        const docs = api.multipleAssetEndpoints(server.web.express);
        const request = supertest(server.web.express);
        const responses = Array.from({length: 10}, () => new EventEmitter() as express.Response);
        const slots = responses.map(res => server.largeAssetPages!.acquire(res));
        try {
            expect(docs.paths['/v1/assets'].get.responses['503'].headers['Retry-After'].schema.example).to.equal(1);
            const busy = await request.get('/v1/assets?limit=101').expect(503).expect('Retry-After', '1');
            expect(busy.body).to.deep.equal({success: false, message: 'Too many large asset requests. Retry in one second.'});
            expect(query.callCount).to.equal(1);
            expect(redis.set.called).to.equal(false);
            rows.pop();
            const small = await request.get('/v1/assets?limit=100').expect(200);
            expect(small.body.data).to.have.length(100);
            expect(redis.set.calledOnce).to.equal(true);
        } finally {
            for (const [i, res] of responses.entries()) {
                (await slots[i])?.();
                res.emit('finish');
            }
            server.socket.io.close();
        }
    });

    it('serves concurrent large pages without a wait when the config sets no limit', async () => {
        const connection = {
            database: {createPool: () => ({})},
            redis: {ioRedis: {}},
            chain: {name: 'test', rpc: {get_info: () => new Promise(() => {})}}
        } as unknown as ConnectionManager;
        const server = new HTTPServer({} as IServerConfig, connection);
        const rows = Array.from({length: 101}, (_, i) => ({asset_id: String(i + 1)}));
        const {ctx, query, formatter} = setup('0', true, rows);
        const total = 12;
        let reads = 0;
        let open!: () => void;
        const allReading = new Promise<void>(resolve => { open = resolve; });
        // Every metadata read stays pending until all twelve requests have reached it.
        sinon.stub(server, 'query').callsFake(async (sql: string) => {
            if (sql.includes('atomicassets_assets_master')) {
                if (++reads === total) open();
                await allReading;
            }
            return query(sql);
        });
        const api = new AssetApi({args: ctx.coreArgs} as AtomicAssetsNamespace,
            server, 'Asset', 'atomicassets_assets_master', formatter);
        api.multipleAssetEndpoints(server.web.express);
        try {
            const replies = await Promise.all(Array.from({length: total}, () =>
                supertest(server.web.express).get('/v1/assets?limit=101')));
            expect(replies.map(res => res.status)).to.deep.equal(Array(total).fill(200));
        } finally {
            server.socket.io.close();
        }
    });

    it('releases both response slots after errors', async () => {
        const connection = {
            database: {createPool: () => ({})},
            redis: {ioRedis: {}},
            chain: {name: 'test', rpc: {get_info: () => new Promise(() => {})}}
        } as unknown as ConnectionManager;
        const server = new HTTPServer({large_asset_pages: {active: 2, queued: 0, wait_ms: 5000}} as IServerConfig, connection);
        const rows = Array.from({length: 101}, (_, i) => ({asset_id: String(i + 1)}));
        const {ctx, query, formatter} = setup('0', true, rows);
        query.onCall(1).rejects(new Error('Query read timeout'));
        query.onCall(3).rejects(new Error('Query read timeout'));
        sinon.stub(server, 'query').callsFake(query);
        const api = new AssetApi({args: ctx.coreArgs} as AtomicAssetsNamespace,
            server, 'Asset', 'atomicassets_assets_master', formatter);
        api.multipleAssetEndpoints(server.web.express);
        const request = supertest(server.web.express);
        try {
            await request.get('/v1/assets?limit=101').expect(408);
            await request.get('/v1/assets?limit=101').expect(408);
            await request.get('/v1/assets?limit=101').expect(200);
        } finally {
            server.socket.io.close();
        }
    });

    it('skips hydration after disconnect during queue admission', async () => {
        const rows = Array.from({length: 101}, (_, i) => ({asset_id: String(i + 1)}));
        const {api, ctx, query} = setup('0', true, rows);
        Object.assign(api.server, {largeAssetPages: new ResponseQueue({active: 2, queued: 8, wait_ms: 5000})});
        let closed = false;
        ctx.acquireResponse = async () => { closed = true; };
        ctx.isDisconnected = () => closed;
        await api.getAssetsAction({limit: '101'}, ctx);
        expect(closed).to.equal(true);
        expect(query.calledOnce).to.equal(true);
    });

    for (const {name, enabled, params, sql} of [
        {name: 'aggregate', enabled: true, params: {}, sql: /FROM atomicassets_asset_counts ac/},
        {name: 'disabled aggregate', enabled: false, params: {}, sql: /SELECT COUNT\(\*\)/},
        {name: 'asset boundary filter', enabled: true, params: {lower_bound: '42'}, sql: /SELECT COUNT\(\*\)/},
    ]) {
        for (const counter of ['0', '3', '9007199254740993']) {
            it(`returns ${name} count ${counter} without filling assets`, async () => {
                const {api, ctx, query, formatter, hook} = setup(counter, enabled);

                expect(await api.getAssetsAction({...params, count: 'true', page: '2', limit: '1'}, ctx))
                    .to.equal(counter);

                expect(query.callCount).to.equal(1);
                expect(query.firstCall.args[0]).to.match(sql);
                expect(formatter.called).to.equal(false);
                expect(hook.called).to.equal(false);
            });
        }
    }

    for (const params of [{}, {count: 'false'}]) {
        it(`still fills assets with ${JSON.stringify(params)}`, async () => {
            const {api, ctx, query, formatter, hook} = setup();

            expect(await api.getAssetsAction(params, ctx)).to.deep.equal([{asset_id: '42', formatted: true}]);

            expect(query.callCount).to.equal(2);
            expect(query.secondCall.args[0]).to.contain('FROM atomicassets_assets_master');
            expect(query.secondCall.args[1]).to.deep.equal(['aatest', ['42']]);
            expect(formatter.calledOnce).to.equal(true);
            expect(hook.calledOnce).to.equal(true);
        });
    }

    it('preserves empty listings', async () => {
        const {api, ctx, query, formatter, hook} = setup('0', true, []);

        expect(await api.getAssetsAction({}, ctx)).to.deep.equal([]);
        expect(query.calledOnce).to.equal(true);
        expect(formatter.called).to.equal(false);
        expect(hook.called).to.equal(false);
    });

    it('skips hydration when the client disconnects during the ID read', async () => {
        const {api, ctx, query, formatter, hook} = setup();
        ctx.isDisconnected = () => query.called;
        await api.getAssetsAction({}, ctx);
        expect(query.calledOnce).to.equal(true);
        expect(formatter.called).to.equal(false);
        expect(hook.called).to.equal(false);
    });

    it('shares one pending hydration per cache key and ordered page, then forgets it', async () => {
        const {ctx, query, formatter} = setup();
        const api = new AssetApi({args: ctx.coreArgs} as AtomicAssetsNamespace,
            ctx.db as HTTPServer, 'Asset', 'atomicassets_assets_master', formatter);
        const load = (key: string) => api.getAssetsAction({}, {...ctx, cacheMissKey: key});
        const [a, b] = await Promise.all([load('first'), load('first'), load('second')]);
        expect(a).to.deep.equal(b);
        expect(formatter.callCount).to.equal(2);
        await load('first');
        expect(formatter.callCount).to.equal(3);
        expect(query.callCount).to.equal(7);
    });

    it('never shares a bypassed read or a custom hook', async () => {
        const {ctx, api, formatter} = setup();
        const plain = new AssetApi({args: ctx.coreArgs} as AtomicAssetsNamespace,
            ctx.db as HTTPServer, 'Asset', 'atomicassets_assets_master', formatter);
        await Promise.all([plain.getAssetsAction({}, ctx), plain.getAssetsAction({}, ctx)]);
        ctx.cacheMissKey = 'same';
        await Promise.all([api.getAssetsAction({}, ctx), api.getAssetsAction({}, ctx)]);
        expect(formatter.callCount).to.equal(4);
    });

    it('keeps different ordered IDs separate and preserves missing IDs', async () => {
        const {ctx, query, formatter} = setup();
        const api = new AssetApi({args: ctx.coreArgs} as AtomicAssetsNamespace,
            ctx.db as HTTPServer, 'Asset', 'atomicassets_assets_master', formatter);
        const ids = [{asset_id: '42'}, {asset_id: '43'}];
        let calls = 0;
        query.callsFake(async (sql: string) => ({
            rows: sql.includes('assets_master') ? [ids[0]] : (++calls === 1 ? ids : [...ids].reverse())
        }));
        const load = () => api.getAssetsAction({}, {...ctx, cacheMissKey: 'same'});
        const [first, second] = await Promise.all([load(), load()]);
        expect(first).to.deep.equal([{asset_id: '42', formatted: true}, '43']);
        expect(second).to.deep.equal([...first].reverse());
    });

    it('releases failed reads and bounds followers on a single page', async () => {
        const {ctx, query, formatter} = setup();
        const api = new AssetApi({args: ctx.coreArgs} as AtomicAssetsNamespace,
            ctx.db as HTTPServer, 'Asset', 'atomicassets_assets_master', formatter);
        const load = () => api.getAssetsAction({}, {...ctx, cacheMissKey: 'same'});
        query.withArgs(sinon.match(/FROM atomicassets_assets_master/)).onFirstCall().rejects(new Error('database'));
        const failed = await Promise.allSettled([load(), load()]);
        expect(failed.map(r => r.status)).to.deep.equal(['rejected', 'rejected']);
        await Promise.all(Array.from({length: 10}, load));
        expect(formatter.callCount).to.equal(2);
    });
});
