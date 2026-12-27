import { ABI } from '@wharfkit/antelope';
import PQueue from 'p-queue';
import { EOSJsDeserializer, StateHistoryConnection } from '@atomichub/antelope-ship-utils';
import type { IBlockRequest, IShipConsumer } from '@atomichub/antelope-ship-utils';

import logger from '../utils/logger';
import ConnectionManager from '../connections/manager';
import { IReaderConfig } from '../types/config';
import { ShipBlock, ShipBlockResponse, ShipTableDelta, ShipTransactionTrace } from '../types/ship';
import { EosioAction, EosioActionTrace, EosioContractRow, EosioTransaction } from '../types/eosio';
import { ContractDB, ContractDBTransaction } from './database';
import { binToHex } from '../utils/binary';
import {
    deserializeEosioType,
    eosioTimestampToDate,
    extractShipContractRows,
    extractShipTraces,
    getActionAbiType,
    getTableAbiType
} from '../utils/eosio';
import DataProcessor, { ProcessingState } from './processor';
import { ContractHandler } from './handlers/interfaces';
import ApiNotificationSender from './notifier';
import Semaphore from '../utils/semaphore';
import { ModuleLoader } from './modules';
import { encodeDatabaseName, encodeRecordNames } from './utils';
import { countSkippedRecord, SkippedRecordReason } from '../metrics/filler-records';

type AbiCache = {
    abi: ABI,
    block_num: number,
    json: any,
    // Set for the ABI the node returned because the contract has no recorded one.
    current?: true
};

type ContractDataEstimation = {
    binary: Uint8Array,
    json: any,
    block_num: number
};

const SKIP_WARNING_INTERVAL_MS = 60_000;

function isAuthorizedByContract(act: EosioAction): boolean {
    return !!act.authorization?.some(authorization => authorization.actor === act.account);
}

function listsAction(abi: ABI, action: string): boolean {
    return abi.actions.some(row => String(row.name) === action);
}

export default class StateReceiver implements IShipConsumer {
    // Time of the last warning per contract and reason. The counter has every
    // skipped record, the log only a sample.
    private readonly skipWarnings = new Map<string, number>();

    currentBlock = 0;
    headBlock = 0;
    lastIrreversibleBlock = 0;

    lastCommittedBlock = 0;
    blocksUntilHead = 0;

    collectedBlocks = 0;
    lastBlockUpdate = 0;
    lastDatabaseTransaction?: ContractDBTransaction;
    handlerDestructors: Array<() => void> = [];

    // Set true when the consumer queue stops on a non-recoverable block error
    // (see consume()). It's a known-dead state: the queue is cleared+paused and
    // no blocks will ever process again. The filler watchdog polls this and exits
    // immediately for a pod restart, instead of waiting out the multi-minute
    // "No blocks processed" stall timer (2026-06-01 incident - recovery took
    // ~10 min because the dead queue only surfaced via the time-based watchdog).
    queueStopped = false;

    readonly name: string;

    readonly dsLock: Semaphore;
    readonly dsQueue: PQueue;

    readonly ship: StateHistoryConnection;
    readonly processor: DataProcessor;
    readonly notifier: ApiNotificationSender;
    readonly database: ContractDB;

    // The block request the package asks for through getRequestBlockConfig().
    // startProcessing() resolves the start block against the durable
    // checkpoint before it hands this receiver to the connection, so the
    // callback reads a settled value rather than recomputing one.
    private startBlock = 0;
    private readonly prefetch: number;

    private readonly abis: {[key: string]: AbiCache};

    constructor(
        readonly config: IReaderConfig,
        readonly connection: ConnectionManager,
        readonly handlers: ContractHandler[],
        readonly modules: ModuleLoader
    ) {
        this.name = config.name;
        this.database = new ContractDB(this.config.name, this.connection);
        this.abis = {};

        this.processor = new DataProcessor(ProcessingState.CATCHUP, this.modules);
        this.processor.onActionTrace('eosio', 'setcode', () => null);
        this.processor.onActionTrace('eosio', 'setabi', () => null);

        // The publish gate closes at the same distance where process() drops to
        // committing one block at a time, so there is one boundary to reason
        // about and no separate configuration key.
        this.notifier = new ApiNotificationSender(this.connection, this.name, (config.db_group_blocks || 12) * 2);

        this.prefetch = config.ship_prefetch_blocks || 10;

        const minConfirm = config.ship_min_block_confirmation || 1;
        let minBlockConfirmation = minConfirm;

        // SHIP stops sending once max_messages_in_flight messages are unacked,
        // and the client acks only after min_block_confirmation processed
        // blocks, so a prefetch depth below the confirmation count never
        // reaches its first ack. The guard runs here, ahead of connection
        // construction, rather than after a stall is observed.
        if (this.prefetch < minConfirm) {
            minBlockConfirmation = Math.max(1, Math.floor(this.prefetch / 2));

            logger.warn(
                `ship_prefetch_blocks (${this.prefetch}) < ship_min_block_confirmation (${minConfirm}) - ` +
                `this will deadlock! Overriding min_block_confirmation to ${minBlockConfirmation}`
            );
        }

        this.ship = connection.createShipConnection({
            min_block_confirmation: minBlockConfirmation,
            allow_empty_deltas: false,
            allow_empty_traces: false,
            allow_empty_blocks: false,
            max_blocks_queue: config.ship_max_blocks_queue ?? 0
        }, new EOSJsDeserializer({ threads: config.ds_ship_threads }));

        // The connection reports through events. Without an 'error' listener an
        // EventEmitter rethrows the emitted error, so this wiring is what keeps
        // a socket failure a log line instead of a process-level throw.
        this.ship.on('error', (error: Error) => logger.error('Ship connection error', error));
        this.ship.on('warning', (message: string, ...meta: any[]) => logger.warn(message, ...meta));
        this.ship.on('info', (message: string, ...meta: any[]) => logger.info(message, ...meta));
        this.ship.on('debug', (message: string, ...meta: any[]) => logger.debug(message, ...meta));

        this.dsQueue = new PQueue({concurrency: 1, autoStart: true});
        this.dsLock = new Semaphore(config.ship_ds_queue_size);
    }

    async startProcessing(): Promise<void> {
        let position = await this.database.getReaderPosition();

        while (position.updated + 10 * 1000 > Date.now()) {
            logger.warn(
                'This reader (' + this.name + ') processed a block less than 10 seconds ago. ' +
                'Please make sure that only 1 reader with the same name is running at the same time.'
            );

            await new Promise(resolve => setTimeout(resolve, 5000));

            position = await this.database.getReaderPosition();
        }

        // Deliberately not seeded from position.live. That column is a one-way
        // latch: it goes true the first time a reader reaches head and nothing
        // ever writes it back, so seeding from it puts a reader that once
        // reached head into head mode however far behind it restarts. Starting
        // in catchup costs nothing, because process() re-evaluates the same
        // head-distance predicate on every block and promotes on the first one
        // that qualifies, before that block's commit or its notifications. The
        // column is still written, since reconcile reads it as a liveness hint.
        this.processor.setState(ProcessingState.CATCHUP);

        let startBlock = position.block_num + 1;

        if (this.config.start_block > 0 && this.config.start_block < startBlock) {
            logger.warn('Reader (' + this.name + ') start block cannot be lower than the last processed block. Ignoring config.');
        }

        startBlock = Math.max(startBlock, this.config.start_block, 2);

        if (this.config.stop_block > 0 && startBlock > this.config.stop_block) {
            throw new Error('Reader end block cannot be lower than the starting block');
        }

        this.startBlock = startBlock;

        logger.info('Reader ' + this.config.name + ' starting on block #' + startBlock);

        for (const handler of this.handlers) {
            this.handlerDestructors.push(await handler.register(this.processor, this.notifier));
        }

        this.currentBlock = startBlock - 1;
        this.lastBlockUpdate = startBlock - 1;

        // Arm the fork guard from the durable checkpoint. lastIrreversibleBlock
        // otherwise stays 0 until the first processed block, so a SHIP serving a
        // rewound head on the very first message after connect (e.g. a node
        // restored from a stale snapshot) passes the guard and the fork path
        // rewinds the reader arbitrarily far, un-doing whatever stale reversible
        // rows it finds along the way. Nothing more than the reversible window
        // below the checkpoint can be a real fork.
        this.lastIrreversibleBlock = Math.max(0, this.currentBlock - StateReceiver.MAX_REVERSIBLE_WINDOW);

        // Reversible bookkeeping older than the guard floor is unreachable by any
        // legitimate fork rollback and only exists to fuel an illegitimate one:
        // rows this stale survive when a past crash skipped the LIB-driven prune.
        await this.database.cleanupStaleReversibleData(this.name, this.lastIrreversibleBlock);

        await this.ship.startProcessing(this);
    }

    async getRequestBlockConfig(): Promise<IBlockRequest> {
        return {
            start_block_num: this.startBlock,
            end_block_num: this.config.stop_block || 0xffffffff,
            max_messages_in_flight: this.prefetch,
            irreversible_only: this.config.irreversible_only || false,
            have_positions: await this.database.getLastReaderBlocks(),
            fetch_block: true,
            fetch_traces: true,
            fetch_deltas: true
        };
    }

    getRequiredDeltas(): string[] {
        return ['contract_row'];
    }

    async stopProcessing(): Promise<void> {
        this.ship.stopProcessing();

        this.handlerDestructors.map(unregister => unregister());
        this.handlerDestructors = [];

        logger.info('Reader stopped at block #' + this.currentBlock);
    }

    // Upper bound on how far below the checkpoint a genuine fork can reach.
    // Antelope LIB trails head by ~330 blocks (last_irreversible refines this
    // upward as soon as the first block is processed); 1000 leaves margin
    // without permitting a month-deep "fork" from a rewound SHIP node.
    private static readonly MAX_REVERSIBLE_WINDOW = 1000;

    async consume(resp: ShipBlockResponse): Promise<void> {
        await this.dsLock.acquire();

        let actionTraces: Awaited<ReturnType<StateReceiver['prepareActionTraces']>>;
        let contractRows: Awaited<ReturnType<StateReceiver['prepareContractRows']>>;

        try {
            actionTraces = await this.prepareActionTraces(resp.this_block.block_num, resp.traces);
            contractRows = await this.prepareContractRows(resp.this_block.block_num, resp.deltas);
        } catch (error) {
            this.dsLock.release();
            throw error;
        }

        this.dsQueue.add(async () => {
            try {
                await this.process(resp, actionTraces, contractRows);
                this.dsLock.release();
            } catch (error) {
                this.dsLock.release();
                this.dsLock.purge();
                this.dsQueue.clear();
                this.dsQueue.pause();

                // Known-dead state: signal the watchdog to restart the pod NOW
                // instead of waiting out the multi-minute stall timer. Recovery
                // is a clean restart (the failed block's txn is already aborted;
                // we replay from the durable contract_readers checkpoint).
                this.queueStopped = true;

                logger.error('Consumer queue stopped due to an error at #' + resp.this_block.block_num, error);
            }
        }).catch((error: any) => {
            logger.error('Block processing error in ds queue at #' + resp.this_block.block_num, error);
        });
    }

    private async process(
        resp: ShipBlockResponse,
        actionTraces: Array<{trace: EosioActionTrace<ContractDataEstimation>, tx: EosioTransaction<ContractDataEstimation>}>,
        contractRows: Array<EosioContractRow<ContractDataEstimation>>
    ): Promise<void> {
        if (resp.this_block.block_num > this.currentBlock + 1) {
            throw new Error('Skipped a block ' + JSON.stringify({
                expected: this.currentBlock + 1,
                processed: resp.this_block.block_num
            }));
        }

        const dbGroupBlocks = this.config.db_group_blocks || 12;

        const blocksUntilHead = (this.config.irreversible_only ? resp.last_irreversible.block_num : resp.head.block_num) - resp.this_block.block_num;
        const isReversible = resp.this_block.block_num > resp.last_irreversible.block_num ? resp.this_block.block_num : 0;
        let commitSize = (isReversible || blocksUntilHead < dbGroupBlocks * 2) ? 1 : dbGroupBlocks;

        if (this.processor.getState() === ProcessingState.CATCHUP && (isReversible || blocksUntilHead < dbGroupBlocks * 2)) {
            logger.info('Catchup completed. Switching to head mode');

            this.processor.setState(ProcessingState.HEAD);
        }

        const db = (this.lastDatabaseTransaction && !isReversible) ? this.lastDatabaseTransaction : await this.database.startTransaction(isReversible);

        try {
            if (resp.this_block.block_num <= this.currentBlock) {
                if (resp.this_block.block_num < this.lastIrreversibleBlock) {
                    throw new Error(
                        'SHIP served block #' + resp.this_block.block_num + ' below the irreversible floor #' +
                        this.lastIrreversibleBlock + ' - refusing to rollback past the reversible window. ' +
                        'The SHIP node is likely serving a rewound head (stale snapshot restore); ' +
                        'the reader will retry until it serves blocks at or above the checkpoint.'
                    );
                }

                logger.info('Chain fork detected. Reverse all blocks which were affected');

                commitSize = 1;
                await db.rollbackReversibleBlocks(resp.this_block.block_num);

                // The rollback restores rows. A handler that caches one in
                // memory would otherwise keep the orphaned branch's value, and
                // nothing later is guaranteed to correct it: the canonical
                // branch need not repeat the delta that set it.
                await this.processor.notifyFork(db);

                this.notifier.sendFork(resp.block);
            }

            // Stamp the gate before this block's notifications are queued, so
            // eligibility is decided per notification rather than for the whole
            // batch at publish time.
            this.notifier.setBlockDistance(blocksUntilHead);

            for (const row of actionTraces) {
                await this.handleActionTrace(resp.block, row.trace, row.tx);
            }

            for (const row of contractRows) {
                await this.handleContractRow(resp.block, row);
            }

            if (isReversible) {
                await db.insert('reversible_blocks', {
                    reader: this.config.name,
                    block_id: Buffer.from(resp.this_block.block_id, 'hex'),
                    block_num: resp.this_block.block_num
                }, ['reader', 'block_num']);

                if (isReversible % 12 === 0) {
                    await db.clearForkDatabase(resp.last_irreversible.block_num);
                }
            }
        } catch (e) {
            logger.error('Error occurred while processing block #' + resp.this_block.block_num);

            // An abort that itself throws (e.g. ROLLBACK against a connection
            // that is already gone for 57P01/08006) must not replace the
            // error being unwound - log it as secondary and keep going so the
            // original error is what reaches the terminal path and the log.
            try {
                await db.abort();
            } catch (abortError) {
                logger.error('Error occurred while aborting transaction for block #' + resp.this_block.block_num, abortError);
            }

            // The transaction is finalized either way; never let a later block
            // pick up an aborted transaction for reuse.
            this.lastDatabaseTransaction = null;

            throw e;
        }

        this.lastDatabaseTransaction = db;
        this.collectedBlocks += 1;

        this.currentBlock = resp.this_block.block_num;
        this.headBlock = resp.head.block_num;
        // max(): LIB never legitimately decreases, and a rewound SHIP's status
        // must not be allowed to lower the fork-guard floor it reports against.
        this.lastIrreversibleBlock = Math.max(this.lastIrreversibleBlock, resp.last_irreversible.block_num);
        this.blocksUntilHead = blocksUntilHead;

        if (this.collectedBlocks >= commitSize) {
            try {
                await this.processor.executeHeadQueue(db);

                if (
                    db.hasWrites() || isReversible ||
                    this.processor.getState() === ProcessingState.HEAD ||
                    resp.this_block.block_num - this.lastBlockUpdate > 500
                ) {
                    await db.updateReaderPosition(resp.block, this.processor.getState() === ProcessingState.HEAD);

                    this.lastBlockUpdate = resp.this_block.block_num;
                }

                await db.commit();

                this.collectedBlocks = 0;
                this.lastDatabaseTransaction = null;
                this.lastCommittedBlock = resp.this_block.block_num;

                await this.processor.notifyCommit();
                await this.notifier.publish();
            } catch (e) {
                if (this.collectedBlocks === 1) {
                    logger.error('Error occurred while executing block #' + resp.this_block.block_num);
                } else {
                    logger.error('Error occurred while executing block range from #' + (resp.this_block.block_num - this.collectedBlocks + 1) + ' to ' + resp.this_block.block_num);
                }

                try {
                    await db.abort();
                } catch (abortError) {
                    logger.error('Error occurred while aborting transaction for block #' + resp.this_block.block_num, abortError);
                }

                this.lastDatabaseTransaction = null;

                throw e;
            }
        }
    }

    private async handleActionTrace(block: ShipBlock, trace: EosioActionTrace<ContractDataEstimation>, tx: EosioTransaction<ContractDataEstimation>): Promise<void> {
        const processingInfo = this.processor.actionTraceNeeded(trace.act.account, trace.act.name);

        if (processingInfo.process && !this.modules.checkTrace(block, tx, trace)) {
            return;
        }

        if (processingInfo.process && this.isUnauthorizedLog(trace.act)) {
            this.skipRecord('unauthorized_log', trace.act.account, {
                name: trace.act.name, block_num: block.block_num, tx_id: tx.id
            });

            return;
        }

        if (processingInfo.deserialize) {
            const abi = await this.fetchContractAbi(trace.act.account, block.block_num);

            if (trace.act.data.json && trace.act.data.block_num === abi.block_num) {
                trace.act.data = trace.act.data.json;
            } else {
                const contractAbi = await this.fetchContractAbiObj(trace.act.account, block.block_num);

                // There is no type to decode an unlisted action with. One the contract authorized
                // can be a log whose loss would go unnoticed, so it is not skipped here. Neither
                // is one under a later recorded ABI, which is not the ABI of this block. Without
                // any recorded ABI the current one decides, and the skip has its own reason.
                if (
                    (abi.block_num >= 0 || abi.current) &&
                    !listsAction(contractAbi, trace.act.name) && !isAuthorizedByContract(trace.act)
                ) {
                    this.skipRecord(abi.current ? 'unlisted_action_current_abi' : 'unlisted_action', trace.act.account, {
                        name: trace.act.name, block_num: block.block_num, tx_id: tx.id, abi_block_num: abi.block_num
                    });

                    return;
                }

                logger.info('Received trace from outdated ABI. Deserializing in sync mode.', {
                    account: trace.act.account, name: trace.act.name
                });

                const type = await this.getActionAbiType(trace.act.account, trace.act.name, block.block_num);

                if (contractAbi && type) {
                    try {
                        trace.act.data = deserializeEosioType(type, trace.act.data.binary, contractAbi, false);
                    } catch (e) {
                        logger.error(
                            'Failed to deserialize trace in sync mode ' +
                            trace.act.account + ':' + trace.act.name + ' (abi version: ' + abi.block_num + ')', e
                        );

                        throw e;
                    }
                }
            }

            if (trace.act.account === 'eosio' && trace.act.name === 'setcode') {
                await this.handleCodeUpdate(block, trace.act);
            } else if (trace.act.account === 'eosio' && trace.act.name === 'setabi') {
                await this.handleAbiUpdate(block, trace.act);
            } else {
                if (logger.isLevelEnabled('debug')) {
                    logger.debug('Trace for reader ' + this.config.name + ' received', {
                        contract: trace.act.account, action: trace.act.name, data: trace.act.data
                    });
                }

                encodeRecordNames(trace.act.data);

                this.processor.processActionTrace(block, tx, trace);
            }
        } else if (processingInfo.process) {
            if (logger.isLevelEnabled('debug')) {
                logger.debug('Trace for reader ' + this.config.name + ' received', {
                    contract: trace.act.account, action: trace.act.name
                });
            }

            // @ts-ignore
            trace.act.data = typeof trace.act.data === 'string' ? trace.act.data : binToHex(trace.act.data);

            this.processor.processActionTrace(block, tx, trace);
        }
    }

    private async handleContractRow(block: ShipBlock, delta: EosioContractRow<ContractDataEstimation>): Promise<void> {
        const processingInfo = this.processor.contractRowNeeded(delta.code, delta.table);

        if (processingInfo.process && !this.modules.checkDelta(block, delta)) {
            return;
        }

        if (processingInfo.deserialize) {
            const abi = await this.fetchContractAbi(delta.code, block.block_num);

            if (delta.value.json && delta.value.block_num === abi.block_num) {
                delta.value = delta.value.json;
            } else {
                logger.info('Received contract row from outdated ABI. Deserializing in sync mode.', {
                    contract: delta.code, table: delta.table, scope: delta.scope
                });

                const contractAbi = await this.fetchContractAbiObj(delta.code, block.block_num);
                const type = await this.getTableAbiType(delta.code, delta.table, block.block_num);

                if (contractAbi && type) {
                    try {
                        delta.value = deserializeEosioType(type, delta.value.binary, contractAbi);
                    } catch (e) {
                        if (processingInfo.skipUndecodable) {
                            this.skipRecord('undecodable_row', delta.code, {
                                table: delta.table, scope: delta.scope, primary_key: delta.primary_key, block_num: block.block_num
                            });

                            return;
                        }

                        logger.error(
                            'Failed to deserialize contract row in sync mode ' +
                            delta.code + ':' + delta.table + ' (abi version: ' + abi.block_num + ')', e
                        );

                        throw e;
                    }
                }
            }

            if (logger.isLevelEnabled('debug')) {
                logger.debug('Contract row for reader ' + this.config.name + ' received', {
                    contract: delta.code, table: delta.table, scope: delta.scope, value: delta.value
                });
            }

            encodeRecordNames(delta.value);
            delta.scope = encodeDatabaseName(delta.scope);

            this.processor.processContractRow(block, delta);
        } else if (processingInfo.process) {
            if (logger.isLevelEnabled('debug')) {
                logger.debug('Contract row for reader ' + this.config.name + ' received', {
                    contract: delta.code, table: delta.table, scope: delta.scope
                });
            }

            // @ts-ignore
            delta.value = typeof delta.value.binary === 'string' ? delta.value.binary : binToHex(delta.value.binary);

            this.processor.processContractRow(block, delta);
        }
    }

    private isUnauthorizedLog(act: EosioAction): boolean {
        return this.processor.isContractLog(act.account, act.name) && !isAuthorizedByContract(act);
    }

    private skipRecord(reason: SkippedRecordReason, contract: string, details: Record<string, unknown>): void {
        countSkippedRecord(this.name, contract, reason);

        const key = contract + ':' + reason;
        const now = Date.now();

        if (now - (this.skipWarnings.get(key) ?? 0) < SKIP_WARNING_INTERVAL_MS) {
            return;
        }

        this.skipWarnings.set(key, now);
        logger.warn('Skipping a record of ' + contract + ' (' + reason + ')', details);
    }

    private async handleAbiUpdate(block: ShipBlock, action: EosioAction): Promise<void> {
        if (typeof action.data !== 'string') {
            let abiObj: ABI;

            try {
                abiObj = this.connection.chain.deserializeAbi(action.data.abi);
            } catch (e) {
                logger.warn('Could not deserialize ABI of ' + action.data.account, e);

                return;
            }

            this.abis[action.data.account] = { json: abiObj, abi: abiObj, block_num: block.block_num };

            try {
                await this.connection.database.query(
                    'INSERT into contract_abis (account, abi, block_num, block_time) VALUES ($1, $2, $3, $4)',
                    [
                        action.data.account,
                        typeof action.data.abi === 'string' ? Buffer.from(action.data.abi, 'hex') : action.data.abi,
                        block.block_num,
                        eosioTimestampToDate(block.timestamp).getTime()
                    ]
                );

                if (this.processor.tracksContractAccount(action.data.account)) {
                    logger.info('ABI updated for contract ' + action.data.account + ' at block #' + block.block_num);
                } else if (logger.isLevelEnabled('debug')) {
                    logger.debug('ABI updated for untracked contract ' + action.data.account + ' at block #' + block.block_num);
                }
            } catch (e) {
                if (e?.code === '23505') {
                    logger.debug('ABI ' + action.data.account + ' already in cache. Ignoring ABI update', e);
                } else {
                    logger.error('Could not persist ABI update for contract ' + action.data.account, e);
                }
            }
        } else {
            logger.error('Could not update ABI for contract because action could not be deserialized');
        }
    }

    private async handleCodeUpdate(block: ShipBlock, action: EosioAction): Promise<void> {
        if (typeof action.data !== 'string') {
            try {
                await this.connection.database.query(
                    'INSERT into contract_codes (account, block_num, block_time) VALUES ($1, $2, $3)',
                    [action.data.account, block.block_num, eosioTimestampToDate(block.timestamp).getTime()]
                );

                if (this.processor.tracksContractAccount(action.data.account)) {
                    logger.info('Code updated for contract ' + action.data.account + ' at block #' + block.block_num);
                } else if (logger.isLevelEnabled('debug')) {
                    logger.debug('Code updated for untracked contract ' + action.data.account + ' at block #' + block.block_num);
                }
            } catch (e) {
                if (e?.code === '23505') {
                    logger.debug('Code ' + action.data.account + ' already in cache. Ignoring code update', e);
                } else {
                    logger.error('Could not persist code update for contract ' + action.data.account, e);
                }
            }
        } else {
            logger.error('Could not update contract code because action could not be deserialized');
        }
    }

    private async prepareActionTraces(
        blockNum: number, data: ShipTransactionTrace[]
    ): Promise<Array<{trace: EosioActionTrace<ContractDataEstimation>, tx: EosioTransaction<ContractDataEstimation>}>> {
        const traces = extractShipTraces(data);

        for (const row of traces) {
            const act = row.trace.act;

            act.data = <any>{
                binary: act.data,
                block_num: null,
                json: null
            };

            const processingInfo = this.processor.actionTraceNeeded(act.account, act.name);

            if (processingInfo.process && this.isUnauthorizedLog(act)) {
                continue;
            }

            if (processingInfo.deserialize && this.modules.checkRawTrace(blockNum, row.tx, row.trace)) {
                try {
                    const abi = await this.fetchContractAbi(act.account, blockNum);

                    if (abi.abi && !listsAction(abi.abi, act.name) && !isAuthorizedByContract(act)) {
                        continue;
                    }

                    const type = getActionAbiType(abi.json, act.account, act.name);

                    act.data = <any>{
                        // @ts-ignore
                        binary: act.data.binary,
                        // @ts-ignore
                        json: deserializeEosioType(type, act.data.binary, abi.abi, false),
                        block_num: abi.block_num
                    };
                } catch (e) {
                    logger.warn('Failed to deserialize trace ' + act.account + ':' + act.name + ' in preprocessing', e);
                }
            }
        }

        return traces;
    }

    private async prepareContractRows(blockNum: number, data: ShipTableDelta[]): Promise<EosioContractRow<ContractDataEstimation>[]> {
        const deltas = extractShipContractRows(data);

        for (const delta of deltas) {
            delta.value = <any>{
                binary: delta.value,
                block_num: null,
                json: null
            };

            const processingInfo = this.processor.contractRowNeeded(delta.code, delta.table);

            if (processingInfo.deserialize && this.modules.checkRawDelta(blockNum, delta)) {
                try {
                    const abi = await this.fetchContractAbi(delta.code, blockNum);
                    const type = getTableAbiType(abi.json, delta.code, delta.table);

                    delta.value = <any>{
                        // @ts-ignore
                        binary: delta.value.binary,
                        // @ts-ignore
                        json: deserializeEosioType(type, delta.value.binary, abi.abi),
                        block_num: abi.block_num
                    };
                } catch (e) {
                    logger.warn('Failed to deserialize table ' + delta.code + ':' + delta.table + ' in preprocessing', e);
                }
            }
        }

        return deltas;
    }

    private async fetchContractAbi(contract: string, blockNum: number): Promise<AbiCache> {
        if (this.abis[contract] && this.abis[contract].block_num <= blockNum) {
            return this.abis[contract];
        }

        let abiJson: any, abiBlock: number;
        let current = false;

        let rawAbi = await this.database.fetchAbi(contract, blockNum);

        if (rawAbi) {
            try {
                abiJson = this.connection.chain.deserializeAbi(rawAbi.data);
                abiBlock = rawAbi.block_num;
            } catch (e) {
                logger.warn('Could not deserialize ABI of ' + contract, e);
            }
        }

        if (!abiJson) {
            logger.warn('Could not find ABI for ' + contract + ' in cache, so requesting it...');

            rawAbi = await this.database.fetchNextAbi(contract, blockNum);

            if (rawAbi) {
                try {
                    abiJson = this.connection.chain.deserializeAbi(rawAbi.data);
                    abiBlock = -1;
                } catch (e) {
                    logger.warn('Could not deserialize ABI of ' + contract, e);
                }
            } else {
                try {
                    abiJson = (await this.connection.chain.rpc.get_abi(contract)).abi;
                    abiBlock = -1;
                    current = true;
                } catch (e) {
                    logger.warn('Could not fetch ABI of ' + contract, e);
                }
            }
        }

        const cache: AbiCache = {
            json: abiJson ? abiJson : null,
            abi: abiJson ? (abiJson instanceof ABI ? abiJson : ABI.from(abiJson)) : null,
            block_num: abiBlock,
            ...(current && { current })
        };

        if (cache.abi === null) {
            logger.warn('ABI for contract ' + contract + ' not found');
        }

        if (!this.abis[contract] || this.abis[contract].block_num <= abiBlock) {
            this.abis[contract] = cache;
        }

        return cache;
    }

    private async fetchContractAbiObj(contract: string, blockNum: number): Promise<ABI> {
        const cache = await this.fetchContractAbi(contract, blockNum);

        if (!cache.abi) {
            throw new Error('ABI not found');
        }

        return cache.abi;
    }

    private async getTableAbiType(contract: string, table: string, blockNum: number): Promise<string | null> {
        const cache = await this.fetchContractAbi(contract, blockNum);

        if (!cache.json) {
            throw new Error('No contract ABI found');
        }

        return getTableAbiType(cache.json, contract, table);
    }

    private async getActionAbiType(contract: string, action: string, blockNum: number): Promise<string | null> {
        const cache = await this.fetchContractAbi(contract, blockNum);

        if (!cache.json) {
            throw new Error('No contract ABI found');
        }

        return getActionAbiType(cache.json, contract, action);
    }
}
