import 'mocha';
import {expect} from 'chai';
import sinon from 'sinon';
import {HTTPServer} from '../../../server';
import {AtomicAssetsContext, AtomicAssetsNamespace} from '../index';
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
