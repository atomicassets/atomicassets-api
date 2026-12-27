import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as sinon from 'sinon';
import { ABI } from '@wharfkit/antelope';
import StateReceiver from './receiver';
import DataProcessor, { ProcessingState } from './processor';
import { ModuleLoader } from './modules';
import logger, { createLogger } from '../utils/logger';

describe('receiver logging', () => {
    const sandbox = sinon.createSandbox();
    afterEach(() => sandbox.restore());

    function setup() {
        const processor = new DataProcessor(ProcessingState.CATCHUP, new ModuleLoader([]));
        const receiver = Object.create(StateReceiver.prototype) as any;
        const query = sandbox.stub().resolves({ rows: [] });
        const abi = ABI.from({ version: 'eosio::abi/1.1' });
        Object.assign(receiver, {
            processor, abis: {},
            connection: { database: { query }, chain: { deserializeAbi: sandbox.stub().returns(abi) } }
        });
        return { receiver, processor, query, abi };
    }

    const block = { block_num: 123, timestamp: '2026-01-01T00:00:00.000' };
    const action = { data: { account: 'example', abi: '00' } };

    it('recognizes active trace/table, binary-only and wildcard listeners through state changes and removal', () => {
        const { processor } = setup();
        expect(processor.tracksContractAccount('example')).to.equal(false);
        const removeTrace = processor.onActionTrace('example', '*', async () => {}, 100, { headOnly: true });
        expect(processor.tracksContractAccount('example')).to.equal(false);
        processor.setState(ProcessingState.HEAD);
        expect(processor.tracksContractAccount('example')).to.equal(true);
        removeTrace();
        expect(processor.tracksContractAccount('example')).to.equal(false);
        processor.setState(ProcessingState.CATCHUP);
        const removeTable = processor.onContractRow('example', '*', async () => {}, 100, { deserialize: false });
        expect(processor.tracksContractAccount('example')).to.equal(true);
        expect(processor.tracksContractAccount('other')).to.equal(false);
        removeTable();
        const removeWildcard = processor.onActionTrace('*', 'transfer', async () => {});
        expect(processor.tracksContractAccount('other')).to.equal(true);
        removeWildcard();
        const removeHeadTable = processor.onContractRow('*', '*', async () => {}, 100, { headOnly: true });
        expect(processor.tracksContractAccount('other')).to.equal(false);
        processor.setState(ProcessingState.HEAD);
        expect(processor.tracksContractAccount('other')).to.equal(true);
        removeHeadTable();
        expect(processor.tracksContractAccount('other')).to.equal(false);
    });

    for (const kind of ['Abi', 'Code']) {
        it(`persists untracked ${kind} updates, logging only at debug, and keeps tracked updates at info`, async () => {
            const { receiver, processor, query, abi } = setup();
            const info = sandbox.stub(logger, 'info');
            const debug = sandbox.stub(logger, 'debug');
            sandbox.stub(logger, 'isLevelEnabled').returns(true);
            await receiver[`handle${kind}Update`](block, action);
            expect(query.calledOnce).to.equal(true);
            expect(info.called).to.equal(false);
            expect(debug.calledOnce).to.equal(true);
            if (kind === 'Abi') expect(receiver.abis.example.abi).to.equal(abi);
            processor.onContractRow('example', '*', async () => {});
            await receiver[`handle${kind}Update`](block, action);
            expect(info.calledOnce).to.equal(true);
        });

        it(`keeps duplicate ${kind} updates at debug and unexpected database errors at error`, async () => {
            const { receiver, query } = setup();
            const info = sandbox.stub(logger, 'info');
            const debug = sandbox.stub(logger, 'debug');
            const error = sandbox.stub(logger, 'error');
            const duplicate = Object.assign(new Error('duplicate'), { code: '23505' });
            query.rejects(duplicate);
            await receiver[`handle${kind}Update`](block, action);
            expect(info.called).to.equal(false);
            expect(debug.calledWith(sinon.match.string, duplicate)).to.equal(true);
            const failure = new Error('database unavailable');
            query.rejects(failure);
            await receiver[`handle${kind}Update`](block, action);
            expect(error.calledWith(sinon.match.string, failure)).to.equal(true);
        });

        it(`retains ${kind} deserialization error diagnostics for untracked contracts`, async () => {
            const { receiver, query } = setup();
            const error = sandbox.stub(logger, 'error');
            await receiver[`handle${kind}Update`](block, { data: 'unparsed' });
            expect(error.calledOnce).to.equal(true);
            expect(query.called).to.equal(false);
        });
    }

    it('logs an invalid untracked ABI with the Error and does not cache it', async () => {
        const { receiver, query } = setup();
        const failure = new Error('invalid ABI');
        receiver.connection.chain.deserializeAbi.throws(failure);
        const warn = sandbox.stub(logger, 'warn');
        await receiver.handleAbiUpdate(block, action);
        expect(warn.calledWith(sinon.match.string, failure)).to.equal(true);
        expect(query.called).to.equal(false);
        expect(receiver.abis.example).to.equal(undefined);
    });

    for (const deserialize of [true, false]) {
        it(`skips action/row debug payload construction when disabled (deserialize=${deserialize})`, async () => {
            const { receiver } = setup();
            const processActionTrace = sandbox.stub();
            const processContractRow = sandbox.stub();
            receiver.processor = {
                actionTraceNeeded: () => ({ process: true, deserialize }),
                contractRowNeeded: () => ({ process: true, deserialize }),
                isContractLog: () => false,
                processActionTrace, processContractRow
            };
            receiver.modules = { checkTrace: () => true, checkDelta: () => true };
            receiver.config = { get name() { throw new Error('debug message constructed'); } };
            receiver.fetchContractAbi = async () => ({ block_num: 123 });
            sandbox.stub(logger, 'isLevelEnabled').returns(false);
            const debug = sandbox.stub(logger, 'debug');
            await receiver.handleActionTrace(block, {
                act: { account: 'example', name: 'transfer', data: { json: { id: 1 }, block_num: 123, binary: '00' } }
            }, {});
            await receiver.handleContractRow(block, {
                code: 'example', table: 'assets', scope: 'example', value: { json: { id: 1 }, block_num: 123, binary: '00' }
            });
            expect(processActionTrace.calledOnce).to.equal(true);
            expect(processContractRow.calledOnce).to.equal(true);
            expect(debug.called).to.equal(false);
        });
    }

    for (const failure of ['open', 'write']) {
        it(`aborts the transaction and rethrows the original error when the error file fails to ${failure}`, async () => {
            const directory = fs.mkdtempSync(join(tmpdir(), 'atomicassets-receiver-'));
            try {
                const errorFile = join(directory, 'error.log');
                if (failure === 'open') fs.mkdirSync(errorFile);
                const output: string[] = [];
                const failing = createLogger({
                    level: 'error', production: true, errorFile, output: { write: line => output.push(line) }
                });
                sandbox.stub(logger, 'error').callsFake(failing.error);
                if (failure === 'write') {
                    sandbox.stub(fs, 'writeSync').throws(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
                }
                const original = new Error('duplicate key value violates unique constraint');
                const abort = sandbox.stub().rejects(new Error('ROLLBACK failed'));
                const receiver = Object.create(StateReceiver.prototype) as any;
                const db = { insert: sandbox.stub().rejects(original), abort };
                Object.assign(receiver, {
                    config: { name: 'test' }, currentBlock: 99, lastIrreversibleBlock: 0, collectedBlocks: 0,
                    lastDatabaseTransaction: db,
                    database: { startTransaction: sandbox.stub().resolves(db) },
                    processor: { getState: () => ProcessingState.HEAD },
                    notifier: { setBlockDistance: sandbox.stub() }
                });
                const position = (block_num: number) => ({ block_num, block_id: 'ab'.repeat(32) });
                let thrown: unknown;
                try {
                    await receiver.process({
                        this_block: position(100), head: position(101), last_irreversible: position(90), block
                    }, [], []);
                } catch (error) {
                    thrown = error;
                }
                expect(thrown).to.equal(original);
                expect(abort.calledOnce).to.equal(true);
                expect(receiver.lastDatabaseTransaction).to.equal(null);
                const messages = output.map(line => JSON.parse(line).msg);
                expect(messages.filter(message => message.startsWith('Cannot write'))).to.have.length(1);
                expect(messages.filter(message => message.startsWith('Error occurred while'))).to.have.length(2);
            } finally {
                sandbox.restore();
                fs.rmSync(directory, { recursive: true, force: true });
            }
        });
    }
});
