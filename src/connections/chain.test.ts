import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createServer } from 'node:tls';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as sinon from 'sinon';
import { ABI, Name, Serializer } from '@wharfkit/antelope';

import ChainApi from './chain';

async function offeredProtocols(request: (endpoint: string) => Promise<void>): Promise<string[]> {
    let offered: string[] = [];
    const server = createServer({
        ALPNCallback({ protocols }) {
            offered = protocols;
            // Reject the handshake after reading the offer. No certificate is needed.
            return undefined;
        },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
        await request(`https://127.0.0.1:${address.port}`);
        return offered;
    } finally {
        server.close();
    }
}

it('offers only HTTP/1.1 to a chain RPC endpoint over TLS', async () => {
    const offered = await offeredProtocols(async endpoint => {
        const api = new ChainApi(endpoint, 'test', 'testchainid');
        await expect(api.client.v1.chain.get_info()).rejects.toThrow();
    });
    expect(offered).toEqual(['http/1.1']);
});

it('keeps the native fetch protocols when the HTTP/1.1 client loads first', async () => {
    // A fresh process has not initialized Node's lazy fetch dispatcher yet.
    const nativeOffer = (...preload: string[]) => offeredProtocols(async endpoint => {
        await promisify(execFile)(process.execPath, [
            ...preload, '-e', 'fetch(process.argv[1]).catch(() => {})', endpoint,
        ], { timeout: 3000 });
    });
    const native = await nativeOffer();
    expect(native).toContain('http/1.1');
    const afterImport = await nativeOffer(
        '--require', require.resolve('@swc-node/register'),
        '--require', resolve(__dirname, '../utils/fetch-http1.ts'),
    );
    expect(afterImport).toEqual(native);
});

/**
 * The RPC adapter renders every decoded client result through one helper, so a
 * float64 the client hands back reaches the caller as a JavaScript number
 * rather than as the fixed-precision string a wharfkit objectify produces.
 * atomicmarket's config row is the shape that matters: its market fees are
 * float64, and the filler stores what this adapter returns.
 */
describe('ChainApi rpc adapter', () => {
    const feeAbi = ABI.from({
        version: 'eosio::abi/1.1',
        structs: [
            {
                name: 'config',
                base: '',
                fields: [
                    { name: 'maker_market_fee', type: 'float64' },
                    { name: 'taker_market_fee', type: 'float64' },
                    { name: 'version', type: 'string' },
                ],
            },
        ],
        actions: [],
        tables: [{ name: 'config', type: 'config', index_type: 'i64', key_names: [], key_types: [] }],
    });

    function decodedConfigRow(): unknown {
        const bytes = Serializer.encode({
            object: { maker_market_fee: 0.02, taker_market_fee: 0.05, version: '1.2.0' },
            type: 'config',
            abi: feeAbi,
        }).array;

        return Serializer.decode({ data: bytes, type: 'config', abi: feeAbi });
    }

    let api: ChainApi;

    beforeEach(() => {
        // The provider is never reached: every client method under test is stubbed.
        api = new ChainApi('http://127.0.0.1:1', 'test', 'testchainid');
    });

    afterEach(() => {
        sinon.restore();
    });

    it('should return a float64 field as a number', async () => {
        sinon.stub(api.client.v1.chain, 'get_info').resolves(decodedConfigRow() as any);

        const result = await api.rpc.get_info();

        expect(result.maker_market_fee).to.equal(0.02);
        expect(typeof result.maker_market_fee).to.equal('number');
        expect(result.taker_market_fee).to.equal(0.05);
        expect(typeof result.taker_market_fee).to.equal('number');
    });

    it('should still render the non-float parts of a decoded result', async () => {
        sinon.stub(api.client.v1.chain, 'get_abi').resolves({
            account_name: Name.from('atomicassets'),
            abi: feeAbi,
        } as any);

        const result = await api.rpc.get_abi('atomicassets');

        expect(result.account_name).to.equal('atomicassets');
        expect(result.abi.version).to.equal('eosio::abi/1.1');
        expect(result.abi.structs[0].fields[2]).to.deep.equal({ name: 'version', type: 'string' });
    });
});
