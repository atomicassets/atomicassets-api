import * as fs from 'fs';
import { Pool, PoolClient } from 'pg';

import { ContractHandler } from '../interfaces';
import logger from '../../../utils/logger';
import { encodeDatabaseName } from '../../utils';
import { positiveIntEnv } from '../../../utils/env';
import { ConfigTableRow } from './types/tables';
import Filler  from '../../filler';
import { DELPHIORACLE_BASE_PRIORITY } from '../delphioracle';
import { ATOMICASSETS_BASE_PRIORITY } from '../atomicassets';
import DataProcessor from '../../processor';
import ApiNotificationSender from '../../notifier';
import { auctionProcessor } from './processors/auctions';
import { balanceProcessor } from './processors/balances';
import { configProcessor } from './processors/config';
import { logProcessor } from './processors/logs';
import { marketplaceProcessor } from './processors/marketplaces';
import { saleProcessor } from './processors/sales';
import { buyofferProcessor } from './processors/buyoffers';
import { bonusfeeProcessor } from './processors/bonusfees';
import { fetchOraclePair, insertOraclePairRow } from '../delphioracle/pairs';
import { JobQueuePriority } from '../../jobqueue';
import { templateBuyofferProcessor } from './processors/template-buyoffers';
import { royaltyProcessor } from './processors/royalties';

const ATOMICMARKET_BASE_PRIORITY = Math.max(ATOMICASSETS_BASE_PRIORITY, DELPHIORACLE_BASE_PRIORITY) + 1000;

// Bounded sales-filters drain (see definitions/migrations/1.6.3). Each
// update_atomicmarket_sales_filters() call consumes at most BATCH_SIZE queue
// rows of each type in a short transaction; the job loops until the queue is
// drained or the per-tick time budget elapses. Env-tunable so ops can retune
// under load without a redeploy. Defaults: 2500 rows/batch, 50 s budget.
//
// 1.7.6 retune (measured on WAX mainnet): batch 5000 had grown past the 2048MB
// work_mem (below), so the recompute spilled to temp files (IO/BuffileWrite,
// ~20-26s/call) instead of running in memory. Sizing the batch to stay WITHIN
// work_mem keeps each call in memory (the original design intent) - we shrink
// the batch rather than raise work_mem because work_mem is per-operation and
// the 6 fillers' DB pods vary in size (a smaller batch lowers memory pressure
// everywhere; a larger work_mem would raise it). Budget raised 30s->50s to use
// the idle half of the 60s job tick (it was draining ~30s then sitting idle
// ~30s); the per-batch shouldDeferDrain() yield keeps a large budget reader-safe.
const SALES_FILTERS_BATCH_SIZE = positiveIntEnv('ATOMICMARKET_SALES_FILTERS_BATCH_SIZE', 2500);
const SALES_FILTERS_DRAIN_BUDGET_MS = positiveIntEnv('ATOMICMARKET_SALES_FILTERS_DRAIN_BUDGET_MS', 50_000);
// Per-batch statement_timeout for the drain query. This is the EFFECTIVE cap on
// a single update_atomicmarket_sales_filters() call. It is applied via
// `SET LOCAL` inside each batch's transaction (see below) - NOT via the pool's
// connection-level statement_timeout, which does not survive PgBouncer
// transaction pooling (the server backend is shared between transactions, so a
// connection-level SET is silently dropped). 2026-05-29 incident: the drain
// was effectively capped at the role's 30 s, timed out (57014) on heavy batches
// during a mint storm, and the queue grew to 9.3M rows. Default 5 min.
const SALES_FILTERS_STATEMENT_TIMEOUT_MS = positiveIntEnv('ATOMICMARKET_SALES_FILTERS_STATEMENT_TIMEOUT_MS', 300_000);
// Per-batch work_mem (MB) for the drain. The recompute (MATERIALIZED CTEs +
// jsonb_each aggregation + sorts) spills to temp files and goes IO-bound when it
// exceeds work_mem, starving the reader's block writes. Raising it keeps the
// recompute in memory. Applied via `SET LOCAL` (same PgBouncer-safe, txn-scoped
// reason as statement_timeout) on the drain's single longRunningPool connection.
//
// 1.7.7 retune: measured on WAX mainnet at batch=2500 - the recompute's working
// set is ~3.5 GB, so at the old 2048MB default every call held 2 GB in memory and
// spilled ~1.5 GB to temp (pgsql_tmp climbing to ~1.5 GB per ~30s call). Raised to
// 5120 MB to hold it in memory + headroom. Safe to size this large: the recompute
// runs SINGLE-THREADED (no parallel workers observed) so this is a hard per-call
// ceiling (no ×workers fan-out), the pool is max:1 (one such query at a time), and
// the primary's memory is dominated by reclaimable page cache (raising work_mem
// displaces cache, not anon - no OOM risk). Smaller chains never approach the
// ceiling (work_mem is a cap, only used if the operation needs it).
const SALES_FILTERS_WORK_MEM_MB = positiveIntEnv('ATOMICMARKET_SALES_FILTERS_WORK_MEM_MB', 5120);
// Per-batch work_mem (MB) for the update_atomicmarket_template_prices() drain.
// 1.7.8 (DB write-spill audit): its PERCENTILE_DISC sorts + per-template hash-agg over
// atomicmarket_stats_prices_master spilled ~284 MB to pgsql_tmp every run at the default
// work_mem (working set ~0.4 GB), going IO-bound against the reader's block-writes. It runs
// on longRunningPool (max:1) but, unlike sales_filters, had NO SET LOCAL work_mem. 1024 MB
// holds the working set in memory with headroom; same single-conn + reclaimable-cache
// safety as SALES_FILTERS_WORK_MEM_MB. A batch recomputes at most BATCH_SIZE templates,
// so this is a generous cap rather than a tight one: it holds an unusually heavy batch
// (a hot template with many symbols across a long price history) in memory.
const TEMPLATE_PRICES_WORK_MEM_MB = positiveIntEnv('ATOMICMARKET_TEMPLATE_PRICES_WORK_MEM_MB', 1024);
// Per-batch statement_timeout (seconds) for the same drain, applied via `SET LOCAL`
// inside runWithWorkMem's transaction - the same PgBouncer-safe, txn-scoped mechanism
// SALES_FILTERS_STATEMENT_TIMEOUT_MS uses (see drainOneBatch/runWithWorkMem above). This
// value EXCEEDS longRunningPool's own connection-level statement_timeout (300s / 5min, see
// the pool config below) by design: a cold-cache batch pays the index and page warm-up
// that a full recompute on an evicted cache measures at 7-8 minutes, past the pool's 5min
// ceiling, and without a per-transaction override the pool cancels it (57014) on every
// interval after any cache-evicting restart. `SET LOCAL` - not a session-level `SET`, and
// not `ALTER FUNCTION ... SET statement_timeout` - is what makes this both effective and
// safe: a session-level SET would leak past this transaction under
// PgBouncer transaction pooling (the server backend is shared across transactions), whereas
// `SET LOCAL` is scoped to the transaction and PostgreSQL reverts it at transaction end
// regardless of pooling mode. A function-scoped ALTER FUNCTION setting was ruled out because
// Postgres arms the statement timer from the session value in effect when the top-level
// statement starts; a setting that only takes hold once execution is already inside the
// function body cannot retroactively extend a timer armed before the call began. It is a
// ceiling, not a target: a steady-state batch of BATCH_SIZE templates runs in seconds.
const TEMPLATE_PRICES_STATEMENT_TIMEOUT_S = positiveIntEnv('ATOMICMARKET_TEMPLATE_PRICES_STATEMENT_TIMEOUT_S', 900);
// Bounded template-prices drain (see definitions/migrations/2.0.6). The recompute is
// queue-driven: atomicmarket_template_prices_updates carries the templates whose price
// inputs changed, and update_atomicmarket_template_prices($1) claims at most $1 of them per
// call, recomputes, and returns the number of queue rows released. The job loops until the
// due queue is empty (released = 0), the per-tick budget elapses, or the reader-priority
// gate flips - the same shape as the sales-filter drain above, and for the same reason: an
// unbounded recompute is ONE uninterruptible statement (128s on WAX at 1s sampling) holding
// the max-1 longRunningPool client, so every other maintenance job queues behind it and the
// reader-lag gate, evaluated at job start, cannot stop a run already in flight. A batch is
// bounded, so the gate is effective mid-backlog. Defaults: 60s cadence, 200 templates per
// batch, 55s budget (the idle remainder of a 60s tick).
const TEMPLATE_PRICES_DRAIN_INTERVAL_S = positiveIntEnv('ATOMICMARKET_TEMPLATE_PRICES_DRAIN_INTERVAL_S', 60);
const TEMPLATE_PRICES_BATCH_SIZE = positiveIntEnv('ATOMICMARKET_TEMPLATE_PRICES_BATCH_SIZE', 200);
const TEMPLATE_PRICES_DRAIN_BUDGET_MS = positiveIntEnv('ATOMICMARKET_TEMPLATE_PRICES_DRAIN_BUDGET_MS', 55_000);

// Bounded stats-market drain (see definitions/migrations/2.0.10). The recompute is
// queue-driven: atomicmarket_stats_markets_updates carries the sales, auctions,
// buyoffers and template buyoffers whose resolved stats row changed, and
// update_atomicmarket_stats_market($1) claims at most $1 of them per call,
// resolves them, and returns the number of queue rows released. The job loops
// until the due queue is empty (released = 0), the per-tick budget elapses, or
// the reader-priority gate flips.
//
// Before 2.0.10 this ran as ONE unbounded statement on the default runtime pool,
// whose connection-level 30s statement_timeout is the only one PgBouncer
// transaction pooling lets through. A backlog larger than 30s of work was
// cancelled (57014) on every tick, the statement's own DELETE-claim rolled back
// with it, and the queue grew instead of draining - a self-sustaining failure an
// operator sees as the stats tables silently stopping. Bounding the batch is what
// makes the per-batch SET LOCAL timeout below meaningful: an unbounded statement
// would still outrun any ceiling.
//
// A batch is four primary-key-driven joins over at most BATCH_SIZE listings plus
// one upsert, so seconds rather than minutes; STATEMENT_TIMEOUT_S is a cold-cache
// ceiling, not a target, and WORK_MEM_MB holds the batch's hash aggregates in
// memory rather than spilling to pgsql_tmp against the reader's block writes.
// The 50s budget leaves the remainder of a 60s tick to the jobs sharing the tier.
const STATS_MARKET_DRAIN_INTERVAL_S = positiveIntEnv('ATOMICMARKET_STATS_MARKET_DRAIN_INTERVAL_S', 60);
const STATS_MARKET_BATCH_SIZE = positiveIntEnv('ATOMICMARKET_STATS_MARKET_BATCH_SIZE', 1000);
const STATS_MARKET_DRAIN_BUDGET_MS = positiveIntEnv('ATOMICMARKET_STATS_MARKET_DRAIN_BUDGET_MS', 50_000);
const STATS_MARKET_STATEMENT_TIMEOUT_S = positiveIntEnv('ATOMICMARKET_STATS_MARKET_STATEMENT_TIMEOUT_S', 300);
const STATS_MARKET_WORK_MEM_MB = positiveIntEnv('ATOMICMARKET_STATS_MARKET_WORK_MEM_MB', 256);

// Sliced cadence for refresh_atomicmarket_sales_filters_price(slice, total_slices).
// 1.7.13: the former hourly single call bulk-enqueued every variable_price listing
// (~235k rows on WAX) into the drain queue in one shot - even with the prio-1 bulk
// lane that's one huge enqueue txn and a WAL/recompute burst that spikes replica
// replay lag. Spreading it over SLICES calls per cycle (stable sale_id modulo, one
// slice per INTERVAL_S tick) keeps the bulk lane bounded (~235k/12 ≈ 20k per slice)
// and flattens the burst, at the same total hourly refresh coverage.
const SALES_FILTERS_PRICE_REFRESH_SLICES = positiveIntEnv('ATOMICMARKET_SALES_FILTERS_PRICE_REFRESH_SLICES', 12);
const SALES_FILTERS_PRICE_REFRESH_INTERVAL_S = positiveIntEnv('ATOMICMARKET_SALES_FILTERS_PRICE_REFRESH_INTERVAL_S', 5 * 60);

// Bounded mint backfill (update_atomicmarket_{sale,buyoffer,auction}_mints).
// Each call is a single set-based UPDATE over at most BATCH_SIZE unmint-ed rows
// and returns the rows resolved; the job loops until a batch resolves 0 rows or
// the budget elapses. Small batches keep each call well under the default pool's
// 30s statement_timeout (these are FUNCTIONs as of migration 1.6.5; before that
// they were procedures that timed out on a 50k-row-per-call loop). Budget stays
// under 30s so the per-tick loop bows out before any single call risks the cap.
const MINTS_BATCH_SIZE = positiveIntEnv('ATOMICMARKET_MINTS_BATCH_SIZE', 2000);
const MINTS_DRAIN_BUDGET_MS = positiveIntEnv('ATOMICMARKET_MINTS_DRAIN_BUDGET_MS', 25_000);

// `consumed` is the sales-filter drain's return column, `released` the
// template-prices and stats-market drains'; both come back as a string when pg
// maps the BIGINT/numeric form, hence the union.
export interface DrainResultRow {
    consumed?: number | string;
    released?: number | string;
}
interface DrainClient {
    query(sql: string, params?: any[]): Promise<{ rows: DrainResultRow[] }>;
    release(): void;
}
interface DrainPool {
    connect(): Promise<DrainClient>;
}

/**
 * Run one bounded drain batch in its own transaction, with statement_timeout
 * raised via `SET LOCAL` BEFORE the drain query.
 *
 * Why the transaction + SET LOCAL (and not the pool's statement_timeout):
 *  - Through PgBouncer transaction pooling, a connection-level statement_timeout
 *    does not stick - so the drain inherited the role default (30 s) and timed
 *    out under load (2026-05-29 incident).
 *  - statement_timeout is armed when the outer statement starts, so raising it
 *    from INSIDE update_atomicmarket_sales_filters() cannot extend the running
 *    call. It must be SET as a separate statement before the drain query.
 *  - PgBouncer keeps one server backend for a transaction's whole lifetime, so
 *    `SET LOCAL` inside BEGIN…COMMIT reliably applies, then reverts at COMMIT.
 */
async function drainOneBatch(
    pool: DrainPool,
    batchSize: number,
    statementTimeoutMs: number,
    workMemMb: number,
): Promise<number> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        try {
            await client.query(`SET LOCAL statement_timeout = ${Number(statementTimeoutMs)}`);
            await client.query(`SET LOCAL work_mem = '${Number(workMemMb)}MB'`);
            // Drop this batch's WAL fsync off the critical path. The drain is
            // derived-data maintenance, not source-of-truth ingestion: if a crash
            // loses a just-committed batch, the queue rows it consumed simply
            // re-drain on the next tick (the recompute is idempotent), so async
            // commit is safe here. The block reader already runs synchronous_commit
            // = off (src/filler/database.ts), but the drain uses its own raw
            // BEGIN…COMMIT on longRunningPool and inherits the server default
            // (`on`) - so every batch was paying an fsync the reader does not.
            // Removing it cuts per-batch commit cost and the WAL-flush contention
            // the drain imposed on the shared volume during a burst.
            await client.query('SET LOCAL synchronous_commit = off');
            const res = await client.query('SELECT update_atomicmarket_sales_filters($1) AS consumed', [batchSize]);
            await client.query('COMMIT');
            return Number(res.rows[0]?.consumed ?? 0);
        } catch (e) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw e;
        }
    } finally {
        client.release();
    }
}

/**
 * Run a single long-running maintenance statement in its own transaction with a
 * raised work_mem + statement_timeout + async commit, generalizing drainOneBatch's
 * SET LOCAL pattern (same PgBouncer-safe, txn-scoped rationale; see drainOneBatch).
 * For heavy aggregations (PERCENTILE_DISC / hash-agg / sorts) the raised work_mem
 * keeps the working set in memory instead of spilling to pgsql_tmp and going
 * IO-bound against the reader's block-writes - the failure class found in the
 * 2026-06 DB write-spill audit. The raised statement_timeout lets a per-statement
 * budget exceed the pool's own connection-level statement_timeout for statements
 * whose cold-cache runtime is known to run longer than that ceiling; `SET LOCAL`
 * reverts at COMMIT so it never leaks onto the connection's next use through
 * PgBouncer transaction pooling. Use on longRunningPool (max:1) so the per-run
 * work_mem and statement_timeout ceilings are bounded to one call at a time.
 *
 * Returns the statement's own rows so a caller can read a bounded drain's
 * released/consumed count (the template-prices batch loop below); `params` is
 * bound rather than interpolated, and is omitted entirely when empty so the
 * no-parameter call keeps its original simple-query shape.
 */
export async function runWithWorkMem(
    pool: DrainPool,
    sql: string,
    workMemMb: number,
    statementTimeoutS: number,
    params: any[] = [],
): Promise<DrainResultRow[]> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        try {
            await client.query(`SET LOCAL work_mem = '${Number(workMemMb)}MB'`);
            await client.query(`SET LOCAL statement_timeout = '${Number(statementTimeoutS)}s'`);
            await client.query('SET LOCAL synchronous_commit = off');
            const res = params.length > 0 ? await client.query(sql, params) : await client.query(sql);
            await client.query('COMMIT');
            return res.rows;
        } catch (e) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw e;
        }
    } finally {
        client.release();
    }
}

/**
 * Drain atomicmarket_sales_filters_updates in bounded batches. Each
 * drainOneBatch() consumes at most batchSize queue rows of each type in its own
 * short transaction (so locks release between batches) and returns the number
 * of queue rows consumed; we loop until the queue is empty (consumed=0), the
 * time budget elapses, OR `shouldYield()` returns true. Returns total rows
 * consumed across the loop.
 *
 * `shouldYield` is checked BETWEEN batches (not just at the start) so a reader
 * that falls behind mid-budget reclaims priority immediately instead of waiting
 * out the whole budget. This matters because a live (committed) batch is ~36s on
 * WAX (WAL + GIN index maintenance on the 46M-row filter table), and the gate
 * was previously only evaluated at tick start (runGatedDrain) - so a large budget
 * starved the block reader 1:1 for its whole window and tripped the watchdog
 * (2026-05-31). Checking it per batch lets the budget be large (fast draining
 * while the reader is idle) AND reader-safe (yield the instant blocksUntilHead
 * climbs). Wiring passes `() => filler.shouldDeferDrain()`.
 * `shouldYield` and `now` are injectable for tests.
 */
export async function drainAtomicmarketSalesFilters(
    pool: DrainPool,
    batchSize: number,
    budgetMs: number,
    statementTimeoutMs: number,
    workMemMb: number,
    shouldYield: () => boolean = () => false,
    now: () => number = Date.now,
): Promise<number> {
    const deadline = now() + budgetMs;
    let total = 0;
    let consumed: number;
    do {
        consumed = await drainOneBatch(pool, batchSize, statementTimeoutMs, workMemMb);
        total += consumed;
    } while (consumed > 0 && now() < deadline && !shouldYield());
    return total;
}

// Keep the projection off the block writer. The SQL function owns the
// backfill cursor and serializes batches across all filler instances.
export async function drainAtomicmarketTemplateListings(
    pool: DrainPool, shouldYield: () => boolean, budgetMs = 2000,
): Promise<number> {
    const deadline = Date.now() + budgetMs;
    let total = 0;
    do {
        const rows = await runWithWorkMem(pool,
            'SELECT update_atomicmarket_template_listings($1) AS consumed', 32, 30, [1000]);
        const consumed = Number(rows[0].consumed);
        if (!consumed) break;
        total += consumed;
    } while (Date.now() < deadline && !shouldYield());
    return total;
}

// Cheap EXISTS probe gating the template-prices drain (2.0.6). Due-ness is
// measured against the READER'S BLOCK TIME, exactly as the claim inside
// update_atomicmarket_template_prices() measures it, and never against wall
// clock: on a lagging filler the two diverge by the lag, so a wall-clock probe
// would report work for aging rows the claim will not take yet and wake the
// drain into an empty batch every tick. Live rows carry refresh_at 0 and are
// always due, so a queue holding real work always probes true.
export const TEMPLATE_PRICES_WORK_PROBE_SQL = `SELECT EXISTS(
                    SELECT 1 FROM atomicmarket_template_prices_updates
                    WHERE refresh_at <= (SELECT MAX(block_time) FROM contract_readers)
                    LIMIT 1
                ) AS has_work`;

/**
 * Drain atomicmarket_template_prices_updates in bounded batches. Each
 * `SELECT update_atomicmarket_template_prices($1)` claims at most batchSize due
 * queue rows, recomputes those templates, releases the claimed rows guarded on
 * their captured seq, and returns the number of QUEUE ROWS RELEASED, not the
 * price rows written, which is why a batch of already-current templates still
 * reports progress and the burn-down is not capped at one batch per tick.
 *
 * Each batch runs in its own transaction via runWithWorkMem (same SET LOCAL
 * treatment as before: raised work_mem, per-batch statement_timeout, async
 * commit), so locks and the max-1 longRunningPool client release between
 * batches. The loop stops when the due queue is empty (released = 0), the time
 * budget elapses, OR `shouldYield()` turns true.
 *
 * `shouldYield` is checked BETWEEN batches, which is what bounding the work buys:
 * a single-statement recompute cannot be interrupted once started, so a reader
 * falling behind mid-run waits out the whole run (128s measured on WAX), while a
 * batch loop releases at the next boundary. Wiring passes
 * `() => filler.shouldDeferDrain()`.
 * `shouldYield` and `now` are injectable for tests.
 */
export async function drainAtomicmarketTemplatePrices(
    pool: DrainPool,
    batchSize: number,
    budgetMs: number,
    statementTimeoutS: number,
    workMemMb: number,
    shouldYield: () => boolean = () => false,
    now: () => number = Date.now,
): Promise<number> {
    const deadline = now() + budgetMs;
    let total = 0;
    let released: number;
    do {
        const rows = await runWithWorkMem(
            pool,
            'SELECT update_atomicmarket_template_prices($1) AS released',
            workMemMb,
            statementTimeoutS,
            [batchSize],
        );
        released = Number(rows[0]?.released ?? 0);
        total += released;
    } while (released > 0 && now() < deadline && !shouldYield());
    return total;
}

// Cheap EXISTS probe gating the stats-market drain (2.0.10). Due-ness is measured
// against the READER'S BLOCK TIME, exactly as the claim inside
// update_atomicmarket_stats_market() measures it, and never against wall clock:
// an auction enqueues a boundary row at end_time * 1000 that only becomes
// claimable once the reader reaches it, so on a lagging filler a wall-clock probe
// would report work the claim will not take and wake the drain into an empty
// batch every tick. Immediate rows carry refresh_at 0 and are always due, so a
// queue holding real work always probes true.
export const STATS_MARKET_WORK_PROBE_SQL = `SELECT EXISTS(
                    SELECT 1 FROM atomicmarket_stats_markets_updates
                    WHERE refresh_at <= (SELECT MAX(block_time) FROM contract_readers)
                    LIMIT 1
                ) AS has_work`;

/**
 * Drain atomicmarket_stats_markets_updates in bounded batches. Each
 * `SELECT update_atomicmarket_stats_market($1)` claims at most batchSize due
 * queue rows, resolves those listings into atomicmarket_stats_markets, releases
 * the claimed rows guarded on their captured seq, and returns the number of
 * QUEUE ROWS RELEASED, not the stats rows written, which is why a batch of
 * already-current listings still reports progress and the burn-down is not
 * capped at one batch per tick.
 *
 * Each batch runs in its own transaction via runWithWorkMem (raised work_mem,
 * per-batch statement_timeout, async commit), so locks and the max-1
 * longRunningPool client release between batches. The loop stops when the due
 * queue is empty (released = 0), the time budget elapses, OR `shouldYield()`
 * turns true.
 *
 * `shouldYield` is checked BETWEEN batches, which is what bounding the work buys:
 * the single-statement recompute this replaces could not be interrupted once
 * started, so a reader falling behind mid-run waited out the whole run - and the
 * run itself was what the 30s pool ceiling cancelled. Wiring passes
 * `() => filler.shouldDeferDrain()`.
 * `shouldYield` and `now` are injectable for tests.
 */
export async function drainAtomicmarketStatsMarket(
    pool: DrainPool,
    batchSize: number,
    budgetMs: number,
    statementTimeoutS: number,
    workMemMb: number,
    shouldYield: () => boolean = () => false,
    now: () => number = Date.now,
): Promise<number> {
    const deadline = now() + budgetMs;
    let total = 0;
    let released: number;
    do {
        const rows = await runWithWorkMem(
            pool,
            'SELECT update_atomicmarket_stats_market($1) AS released',
            workMemMb,
            statementTimeoutS,
            [batchSize],
        );
        released = Number(rows[0]?.released ?? 0);
        total += released;
    } while (released > 0 && now() < deadline && !shouldYield());
    return total;
}

interface MintsPool {
    query(sql: string, params?: any[]): Promise<{ rows: Array<{ updated?: number | string }> }>;
}

// fnName is interpolated into the SQL (identifier context - can't be a bind
// param), so it MUST come from this fixed allowlist. The call sites pass
// constants; the guard in drainAtomicmarketMints makes that safe-by-construction
// and rejects any accidental/untrusted value rather than risk SQL injection.
const MINT_BACKFILL_FUNCTIONS = new Set([
    'update_atomicmarket_sale_mints',
    'update_atomicmarket_buyoffer_mints',
    'update_atomicmarket_auction_mints',
    'update_atomicmarket_template_buyoffer_mints',
]);

/**
 * Backfill template_mint via the bounded mint FUNCTIONs in small batches.
 *
 * Each `SELECT <fnName>($1,$2,$3)` runs one set-based UPDATE over at most
 * batchSize unmint-ed rows (autocommit - the function is not wrapped in an
 * explicit txn, and unlike the sales-filter drain it needs no SET LOCAL because
 * small batches finish well under the statement_timeout) and returns the rows
 * resolved. We loop until a batch resolves 0 rows or the budget elapses.
 *
 * Stop on `updated === 0`, NOT on `updated < batchSize`: the function's HAVING
 * guard skips rows whose assets aren't minted yet, so a batch can resolve fewer
 * than batchSize while resolvable work remains - but when it resolves 0, nothing
 * is currently resolvable and the next 60s tick re-probes. `fnName` is checked
 * against MINT_BACKFILL_FUNCTIONS because it is interpolated into the SQL.
 * `shouldYield` is checked between batches (same reader-priority rationale as
 * drainAtomicmarketSalesFilters). `shouldYield` and `now` are injectable for tests.
 */
export async function drainAtomicmarketMints(
    pool: MintsPool,
    fnName: string,
    contract: string,
    lastIrreversibleBlock: number,
    batchSize: number,
    budgetMs: number,
    shouldYield: () => boolean = () => false,
    now: () => number = Date.now,
): Promise<number> {
    if (!MINT_BACKFILL_FUNCTIONS.has(fnName)) {
        throw new Error(`drainAtomicmarketMints: refusing to call unknown function "${fnName}"`);
    }
    const deadline = now() + budgetMs;
    let total = 0;
    let updated: number;
    do {
        const res = await pool.query(
            `SELECT ${fnName}($1, $2, $3) AS updated`,
            [contract, lastIrreversibleBlock, batchSize],
        );
        updated = Number(res.rows[0]?.updated ?? 0);
        total += updated;
    } while (updated > 0 && now() < deadline && !shouldYield());
    return total;
}

/**
 * Which slice of the sliced bulk price refresh is due now. Clock-derived rather
 * than a mutable counter: stateless across restarts (no missed/double-slice
 * bookkeeping), and a tick skipped by the reader-priority gate simply re-enqueues
 * on the next full cycle - coverage self-heals. Deterministic for tests.
 */
export function priceRefreshSlice(nowMs: number, intervalS: number, totalSlices: number): number {
    return Math.floor(nowMs / (intervalS * 1000)) % totalSlices;
}

/**
 * Shared reader-priority wrapper for the maintenance drain jobs (sales filters +
 * the 4 mint backfills). Enforces the ordering the robustness fix depends on:
 *
 *   1. defer if the reader is catching up  (Filler.shouldDeferDrain - Layer 1)
 *   2. else skip if there's nothing queued  (cheap EXISTS probe)
 *   3. else run the bounded drain
 *
 * A deferred reader touches NEITHER the probe NOR the drain, so the gate gives
 * block-writes absolute priority during bursts / post-restart catch-up. Returns
 * a status purely so the wiring is unit-testable without a live Filler/DB; the
 * JobQueue callback ignores the return value.
 */
export async function runGatedDrain(
    filler: { shouldDeferDrain(): boolean },
    hasWork: () => Promise<boolean>,
    drain: () => Promise<number>,
): Promise<'deferred' | 'no-work' | number> {
    if (filler.shouldDeferDrain()) {
        return 'deferred';
    }
    if (!(await hasWork())) {
        return 'no-work';
    }
    return drain();
}

// Per-drain-table extra WHERE predicate for the mintsHasWork EXISTS probe.
// `table` is keyof this closed const map and the appended value is a trusted
// literal from the same map, so neither interpolation in mintsWorkProbeSql can
// carry untrusted input. template_buyoffers needs `AND state = 2`: only SOLD
// template_buyoffers ever own an nft, so the probe must match the drain
// FUNCTION's own state filter - otherwise it matches the millions of
// never-mintable non-SOLD nulls (the gate would never report no-work) and can't
// use the atomicmarket_template_buyoffers_missing_mint partial index.
export const MINTS_WORK_FILTER = {
    atomicmarket_sales: '',
    atomicmarket_buyoffers: '',
    atomicmarket_auctions: '',
    atomicmarket_template_buyoffers: 'AND state = 2',
} as const;

export type MintsWorkTable = keyof typeof MINTS_WORK_FILTER;

// Builds the cheap EXISTS probe that gates a mint drain (params: $1 contract,
// $2 last-irreversible-block). Pure + exported so the per-table predicate is
// unit-testable without a live DB.
export function mintsWorkProbeSql(table: MintsWorkTable): string {
    return `SELECT EXISTS(
                    SELECT 1 FROM ${table}
                    WHERE template_mint IS NULL
                        AND market_contract = $1
                        AND created_at_block <= $2
                        ${MINTS_WORK_FILTER[table]}
                    LIMIT 1
                ) AS has_work`;
}

export type AtomicMarketArgs = {
    atomicmarket_account: string,
    atomicassets_account: string,
    delphioracle_account: string,

    store_logs: boolean
};

export enum SaleState {
    WAITING = 0,
    LISTED = 1,
    CANCELED = 2,
    SOLD = 3
}

export enum AuctionState {
    WAITING = 0,
    LISTED = 1,
    CANCELED = 2
}

export enum BuyofferState {
    PENDING = 0,
    DECLINED = 1,
    CANCELED = 2,
    ACCEPTED = 3
}

export enum TemplateBuyofferState {
    LISTED = 0,
    CANCELED = 1,
    SOLD = 2
}

// atomicmarket_royalty_payouts.listing_type - the settlement action a payout was
// distributed by, resolved from the log trace's creator-action ancestry (see
// resolveSettlement in processors/royalties.ts). UNRESOLVED never drops the
// payout - it just means the linkage could not be traced.
export enum RoyaltyListingType {
    UNRESOLVED = 0,
    SALE = 1,
    AUCTION = 2,
    BUYOFFER = 3,
    TEMPLATE_BUYOFFER = 4
}

// atomicmarket_royalty_payouts.category - which part of the royalty split engine
// produced the payout row.
export enum RoyaltyPayoutCategory {
    FOUNDERS = 1,
    TEMPLATE = 2,
    ATTRIBUTE = 3,
    DUST = 4
}

export enum AtomicMarketUpdatePriority {
    TABLE_BALANCES = ATOMICMARKET_BASE_PRIORITY + 10,
    TABLE_MARKETPLACES = ATOMICMARKET_BASE_PRIORITY + 10,
    TABLE_CONFIG = ATOMICMARKET_BASE_PRIORITY + 10,
    TABLE_BONUSFEES = ATOMICMARKET_BASE_PRIORITY + 10,
    TABLE_ROYALTIES = ATOMICMARKET_BASE_PRIORITY + 10,
    ACTION_CREATE_SALE = ATOMICMARKET_BASE_PRIORITY + 20,
    ACTION_CREATE_AUCTION = ATOMICMARKET_BASE_PRIORITY + 20,
    ACTION_CREATE_BUYOFFER = ATOMICMARKET_BASE_PRIORITY + 20,
    ACTION_CREATE_TEMPLATE_BUYOFFER = ATOMICMARKET_BASE_PRIORITY + 20,
    TABLE_AUCTIONS = ATOMICMARKET_BASE_PRIORITY + 30,
    ACTION_UPDATE_SALE = ATOMICMARKET_BASE_PRIORITY + 40,
    ACTION_UPDATE_AUCTION = ATOMICMARKET_BASE_PRIORITY + 40,
    ACTION_UPDATE_BUYOFFER = ATOMICMARKET_BASE_PRIORITY + 40,
    ACTION_UPDATE_TEMPLATE_BUYOFFER = ATOMICMARKET_BASE_PRIORITY + 40,
    ACTION_LOG_ROYALTIES = ATOMICMARKET_BASE_PRIORITY + 40,
    LOGS = ATOMICMARKET_BASE_PRIORITY
}

/**
 * A symbol pair mapping that a config delta removed or changed, and the last
 * block it still prices.
 */
export interface ReplacedSymbolPair {
    listing_symbol: string;
    settlement_symbol: string;
    delphi_contract: string;
    delphi_pair_name: string;
    invert_delphi_pair: boolean;
    last_block: number;
}

export default class AtomicMarketHandler extends ContractHandler {
    static handlerName = 'atomicmarket';

    declare readonly args: AtomicMarketArgs;

    config: ConfigTableRow;

    // Last block still recorded under the pre-v2 rules for this market contract
    // (atomicmarket_config.v2_marker_block, migration 2.0.9); the legacy bundle
    // rules apply from the block after it. Null means the flip is unproven for
    // this database and the rules stay off: see legacy-bundles.ts for why the
    // stored version cannot gate them alone.
    v2MarkerBlock: number | null = null;

    // Mappings replaced in the commit batch being executed, in block order. The
    // queue applies every config delta of a batch before the first sale of it,
    // so a sale from an earlier block looks its mapping up here
    // (processors/sales.ts). Emptied when the batch commits.
    replacedSymbolPairs: ReplacedSymbolPair[] = [];

    static async setup(client: PoolClient): Promise<boolean> {
        const existsQuery = await client.query(
            'SELECT EXISTS (SELECT FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2)',
            ['public', 'atomicmarket_config']
        );

        const views = [
            'atomicmarket_assets_master', 'atomicmarket_auctions_master',
            'atomicmarket_sales_master', 'atomicmarket_sale_prices_master',
            'atomicmarket_stats_prices_master', 'atomicmarket_buyoffers_master',
            'atomicmarket_template_buyoffers_master'
        ];

        const procedures = ['atomicmarket_auction_mints', 'atomicmarket_buyoffer_mints', 'atomicmarket_sale_mints', 'atomicmarket_template_buyoffer_mints'];

        if (!existsQuery.rows[0].exists) {
            logger.info('Could not find AtomicMarket tables. Create them now...');

            await client.query(fs.readFileSync('./definitions/tables/atomicmarket_tables.sql', {
                encoding: 'utf8'
            }));

            for (const view of views) {
                await client.query(fs.readFileSync('./definitions/views/' + view + '.sql', {encoding: 'utf8'}));
            }

            for (const procedure of procedures) {
                await client.query(fs.readFileSync('./definitions/procedures/' + procedure + '.sql', {encoding: 'utf8'}));
            }

            logger.info('AtomicMarket tables successfully created');

            return true;
        }

        return false;
    }

    static async upgrade(client: PoolClient, version: string): Promise<void> {
        if (version === '1.2.2') {
            await client.query('DROP VIEW IF EXISTS atomicmarket_assets_master CASCADE;');
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_assets_master.sql', {encoding: 'utf8'}));

            await client.query(fs.readFileSync('./definitions/procedures/atomicmarket_auction_mints.sql', {encoding: 'utf8'}));
            await client.query(fs.readFileSync('./definitions/procedures/atomicmarket_buyoffer_mints.sql', {encoding: 'utf8'}));
            await client.query(fs.readFileSync('./definitions/procedures/atomicmarket_sale_mints.sql', {encoding: 'utf8'}));
        }

        if (version === '1.3.4') {
            // hotfix broken filler
            const data = await client.query('SELECT * FROM atomicmarket_buyoffers_assets WHERE buyoffer_id = 609405 AND asset_id = 1099601520940');

            if (data.rowCount > 0) {
                await client.query('DELETE FROM atomicmarket_buyoffers_assets WHERE buyoffer_id = 609405;');
                await client.query('DELETE FROM atomicmarket_buyoffers WHERE buyoffer_id = 609405;');
            }
        }

        if (version === '1.3.13') {
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_stats_prices_master.sql', {encoding: 'utf8'}));
        }

        if (version === '1.3.20') {
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_auctions_master.sql', {encoding: 'utf8'}));
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_buyoffers_master.sql', {encoding: 'utf8'}));
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_sales_master.sql', {encoding: 'utf8'}));
        }

        if (version === '1.3.23') {
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_template_buyoffers_master.sql', {encoding: 'utf8'}));
            await client.query(fs.readFileSync('./definitions/procedures/atomicmarket_template_buyoffer_mints.sql', {encoding: 'utf8'}));
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_assets_master.sql', {encoding: 'utf8'}));
        }

        if (version === '1.3.24') {
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_auctions_master.sql', {encoding: 'utf8'}));
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_buyoffers_master.sql', {encoding: 'utf8'}));
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_template_buyoffers_master.sql', {encoding: 'utf8'}));
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_sales_master.sql', {encoding: 'utf8'}));
        }

        if (version === '2.0.2') {
            // Royalty read layer: the four listing master views gain a trailing
            // current_collection_fee column (live atomicassets_collections.market_fee,
            // as opposed to the listing-time collection_fee snapshot already stored on
            // the row). CREATE OR REPLACE VIEW cannot add a column at a non-trailing
            // position, but appending at the end keeps it valid without a DROP.
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_auctions_master.sql', {encoding: 'utf8'}));
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_buyoffers_master.sql', {encoding: 'utf8'}));
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_template_buyoffers_master.sql', {encoding: 'utf8'}));
            await client.query(fs.readFileSync('./definitions/views/atomicmarket_sales_master.sql', {encoding: 'utf8'}));
        }

    }

    constructor(filler: Filler, args: {[key: string]: any}) {
        super(filler, args);

        if (typeof args.atomicmarket_account !== 'string') {
            throw new Error('AtomicMarket: Argument missing in atomicmarket handler: atomicmarket_account');
        }
    }

    async init(client: PoolClient): Promise<void> {
        const configQuery = await client.query(
            'SELECT * FROM atomicmarket_config WHERE market_contract = $1',
            [this.args.atomicmarket_account]
        );

        if (configQuery.rows.length === 0) {
            const configTable = await this.connection.chain.rpc.get_table_rows({
                json: true, code: this.args.atomicmarket_account,
                scope: this.args.atomicmarket_account, table: 'config'
            });

            if (configTable.rows.length === 0) {
                throw new Error('AtomicMarket: Unable to fetch atomicmarket version');
            }

            const config: ConfigTableRow = configTable.rows[0];

            this.args.delphioracle_account = config.delphioracle_account;
            this.args.atomicassets_account = config.atomicassets_account;

            await client.query(
                'INSERT INTO atomicmarket_config ' +
                '(' +
                    'market_contract, assets_contract, delphi_contract, ' +
                    'version, maker_market_fee, taker_market_fee, ' +
                    'minimum_auction_duration, maximum_auction_duration, ' +
                    'minimum_bid_increase, auction_reset_duration' +
                ') ' +
                'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
                [
                    this.args.atomicmarket_account,
                    this.args.atomicassets_account,
                    config.delphioracle_account,
                    config.version,
                    config.maker_market_fee,
                    config.taker_market_fee,
                    config.minimum_auction_duration,
                    config.maximum_auction_duration,
                    config.minimum_bid_increase,
                    config.auction_reset_duration
                ]
            );

            // Seed supported tokens from chain config, updating token_contract if
            // a pre-existing catalog row predates an on-chain updconftoken swap.
            for (const token of config.supported_tokens) {
                await client.query(
                    'INSERT INTO atomicmarket_tokens (market_contract, token_contract, token_symbol, token_precision) ' +
                    'VALUES ($1, $2, $3, $4) ' +
                    'ON CONFLICT (market_contract, token_symbol) DO UPDATE SET token_contract = EXCLUDED.token_contract',
                    [
                        this.args.atomicmarket_account,
                        token.token_contract,
                        token.token_symbol.split(',')[1],
                        token.token_symbol.split(',')[0]
                    ]
                );
            }

            // Seed supported symbol pairs from chain config, updating mapping fields if
            // a pre-existing row predates a delphi pair change. Each one needs its
            // oracle pair, and the oracle handler loads only the first ones.
            const oracleQuery = await client.query(
                'SELECT delphi_pair_name FROM delphioracle_pairs WHERE contract = $1',
                [config.delphioracle_account]
            );
            const oraclePairs = new Set<string>(oracleQuery.rows.map(row => row.delphi_pair_name));
            let headBlock: number | undefined;

            for (const pair of config.supported_symbol_pairs) {
                const pairName = encodeDatabaseName(pair.delphi_pair_name);

                if (!oraclePairs.has(pairName)) {
                    headBlock ??= Number(String((await this.connection.chain.rpc.get_info()).head_block_num));

                    const row = await fetchOraclePair(
                        this.connection.chain.rpc, config.delphioracle_account, pair.delphi_pair_name, headBlock
                    );

                    if (row === null) {
                        logger.warn(
                            'AtomicMarket: skipping symbol pair ' + pair.listing_symbol + ':' + pair.settlement_symbol +
                            ', the chain does not have its delphi pair ' + pair.delphi_pair_name + ' of ' +
                            config.delphioracle_account + ' in a usable form'
                        );

                        continue;
                    }

                    await insertOraclePairRow(client, row);
                    oraclePairs.add(pairName);
                }

                await client.query(
                    'INSERT INTO atomicmarket_symbol_pairs (market_contract, listing_symbol, settlement_symbol, delphi_contract, delphi_pair_name, invert_delphi_pair) ' +
                    'VALUES ($1, $2, $3, $4, $5, $6) ' +
                    'ON CONFLICT (market_contract, listing_symbol, settlement_symbol) DO UPDATE SET ' +
                    'delphi_contract = EXCLUDED.delphi_contract, delphi_pair_name = EXCLUDED.delphi_pair_name, invert_delphi_pair = EXCLUDED.invert_delphi_pair',
                    [
                        this.args.atomicmarket_account,
                        pair.listing_symbol.split(',')[1],
                        pair.settlement_symbol.split(',')[1],
                        config.delphioracle_account,
                        pairName,
                        pair.invert_delphi_pair
                    ]
                );
            }

            // No marker: this seed reads the version at chain head, which proves
            // nothing about where the flip sits. A reader that observes a later
            // config delta records it then (processors/config.ts).
            this.v2MarkerBlock = null;
            this.config = config;
        } else {
            this.args.delphioracle_account = configQuery.rows[0].delphi_contract;
            this.args.atomicassets_account = configQuery.rows[0].assets_contract;

            const tokensQuery = await this.connection.database.query(
                'SELECT * FROM atomicmarket_tokens WHERE market_contract = $1',
                [this.args.atomicmarket_account]
            );

            const pairsQuery = await this.connection.database.query(
                'SELECT * FROM atomicmarket_symbol_pairs WHERE market_contract = $1',
                [this.args.atomicmarket_account]
            );

            this.v2MarkerBlock = configQuery.rows[0].v2_marker_block === null ||
                typeof configQuery.rows[0].v2_marker_block === 'undefined'
                ? null
                : Number(configQuery.rows[0].v2_marker_block);

            this.config = {
                ...configQuery.rows[0],
                supported_symbol_pairs: pairsQuery.rows.map(row => ({
                    listing_symbol: 'X,' + row.listing_symbol,
                    settlement_symbol: 'X,' + row.settlement_symbol,
                    invert_delphi_pair: row.invert_delphi_pair,
                    delphi_pair_name: row.delphi_pair_name
                })),
                supported_tokens: tokensQuery.rows.map(row => ({
                    token_contract: row.token_contract,
                    token_symbol: row.token_precision + ',' + row.token_symbol
                })),
                auction_counter: '0',
                sale_counter: '0',
                delphioracle_account: this.args.delphioracle_account,
                atomicassets_account: this.args.atomicassets_account
            };
        }
    }

    async deleteDB(client: PoolClient): Promise<void> {
        const tables = [
            'atomicmarket_auctions', 'atomicmarket_auctions_assets', 'atomicmarket_auctions_bids',
            'atomicmarket_sales', 'atomicmarket_buyoffers', 'atomicmarket_buyoffers_assets',
            'atomicmarket_config', 'atomicmarket_delphi_pairs', 'atomicmarket_marketplaces',
            'atomicmarket_token_symbols', 'atomicmarket_bonusfees', 'atomicmarket_balances',
            'atomicmarket_stats_markets', 'atomicmarket_template_prices',
            'atomicmarket_template_buyoffers', 'atomicmarket_template_buyoffers_assets',
            'atomicmarket_royalties_config', 'atomicmarket_royalties_templates',
            'atomicmarket_royalties_attributes', 'atomicmarket_royalty_payouts',
        ];

        for (const table of tables) {
            await client.query(
                'DELETE FROM ' + client.escapeIdentifier(table) + ' WHERE market_contract = $1',
                [this.args.atomicmarket_account]
            );
        }
    }

    async register(processor: DataProcessor, notifier: ApiNotificationSender): Promise<() => any> {
        const destructors: Array<() => any> = [];

        destructors.push(processor.registerContractLogs(this.args.atomicmarket_account, [
            'lognewsale', 'lognewauct', 'lognewbuyo', 'lognewtbuyo', 'logsalestart', 'logauctstart',
            'logroyfound', 'logroytempl', 'logroyattr', 'logroydust'
        ]));

        // Dedicated pool for long-running maintenance jobs (sales_filters, template_prices).
        // The main pool's 30s statement_timeout is too short and SET LOCAL is ineffective
        // through PgBouncer transaction pooling, so these jobs need their own pool.
        //
        // connectionTimeoutMillis must be ≥ statement_timeout: with max:1 and multi-minute
        // work units, queued calls would otherwise hit the parent pool's 5s acquire timeout
        // (postgres.ts:40) while the single client is still running the previous invocation.
        // Observed on WAX mainnet where update_atomicmarket_sales_filters() can run >5s and
        // every subsequent job call failed with "timeout exceeded when trying to connect".
        const longRunningPool: Pool = this.connection.database.createPool({
            connectionTimeoutMillis: 10 * 60 * 1_000, // 10 min - headroom over statement_timeout
            statement_timeout: 300_000, // 5 min
            max: 1,
        });
        destructors.push(() => { void longRunningPool.end().catch(() => {}); });

        destructors.push(auctionProcessor(this, processor, notifier));
        destructors.push(balanceProcessor(this, processor));
        destructors.push(bonusfeeProcessor(this, processor));
        destructors.push(buyofferProcessor(this, processor, notifier));
        destructors.push(templateBuyofferProcessor(this, processor, notifier));
        destructors.push(configProcessor(this, processor));
        destructors.push(marketplaceProcessor(this, processor));
        destructors.push(saleProcessor(this, processor, notifier));
        // Payouts are core settled data, not a store_logs-gated audit trail - register
        // unconditionally like the other core table/action processors above.
        destructors.push(royaltyProcessor(this, processor));

        if (this.args.store_logs) {
            destructors.push(logProcessor(this, processor));
        }

        // Reader-priority gate + EXISTS probe + bounded drain are sequenced by
        // runGatedDrain (defer while the reader is catching up so it keeps
        // block-write priority during bursts / post-restart catch-up; the deduped
        // queue stays bounded meanwhile - see Filler.shouldDeferDrain). The probe
        // SQL (incl. each table's trusted predicate) is built by the exported,
        // unit-tested mintsWorkProbeSql - see MINTS_WORK_FILTER for why
        // template_buyoffers needs `AND state = 2`.
        const mintsHasWork = (table: MintsWorkTable) => async (): Promise<boolean> => {
            const probe = await this.connection.database.query(
                mintsWorkProbeSql(table),
                [this.args.atomicmarket_account, this.filler.reader.lastIrreversibleBlock]
            );
            return probe.rows[0]?.has_work === true;
        };
        const drainMints = (fnName: string) => (): Promise<number> => drainAtomicmarketMints(
            this.connection.database,
            fnName,
            this.args.atomicmarket_account,
            this.filler.reader.lastIrreversibleBlock,
            MINTS_BATCH_SIZE,
            MINTS_DRAIN_BUDGET_MS,
            // yield between batches the moment the reader falls behind (not just
            // at tick start) so the drain never starves block-writes for a full budget
            () => this.filler.shouldDeferDrain(),
        );

        this.filler.jobs.add('update_atomicmarket_sale_mints', 60, JobQueuePriority.MEDIUM, () =>
            runGatedDrain(
                this.filler,
                mintsHasWork('atomicmarket_sales'),
                drainMints('update_atomicmarket_sale_mints'),
            ));

        this.filler.jobs.add('update_atomicmarket_buyoffer_mints', 60, JobQueuePriority.MEDIUM, () =>
            runGatedDrain(
                this.filler,
                mintsHasWork('atomicmarket_buyoffers'),
                drainMints('update_atomicmarket_buyoffer_mints'),
            ));

        this.filler.jobs.add('update_atomicmarket_auction_mints', 60, JobQueuePriority.MEDIUM, () =>
            runGatedDrain(
                this.filler,
                mintsHasWork('atomicmarket_auctions'),
                drainMints('update_atomicmarket_auction_mints'),
            ));

        this.filler.jobs.add('update_atomicmarket_template_buyoffer_mints', 60, JobQueuePriority.MEDIUM, () =>
            runGatedDrain(
                this.filler,
                mintsHasWork('atomicmarket_template_buyoffers'),
                drainMints('update_atomicmarket_template_buyoffer_mints'),
            ));

        // Cadence bumped 20s → 60s and gated by a cheap EXISTS probe after the
        // 2026-04-24 00:01 UTC cliff where cold-cache joins across atomicassets_*
        // tables saturated Cinder I/O on eca-wax-mainnet-cluster. The proc is
        // event-driven (reads atomicmarket_sales_filters_updates queue) but
        // still pays temp-table + CTE-plan cost per empty-queue run. The probe
        // races harmlessly with the proc's own DELETE on the queue - a late
        // insertion between probe and call just falls through to the proc,
        // which returns quickly if the queue is drained by then.
        // Drain the queue in bounded batches. update_atomicmarket_sales_filters
        // ($1) consumes at most $1 queue rows of each type per call in a SHORT
        // transaction and returns the number consumed; the drain loops (each call
        // its own txn, so locks release between batches) until the queue is empty
        // or the time budget elapses.
        //
        // Reader-priority gate (re-added 1.6.6, via runGatedDrain): defer the drain
        // while the reader is catching up so it keeps block-write priority during
        // bursts and post-restart catch-up - the contention that repeatedly knocked
        // the reader behind and wedged it. The gate was REMOVED in 1.6.3 because the
        // then-unbounded drain + gate doom-looped (queue grew unbounded while
        // gated). 1.6.4 dedup (unique partial indexes) now caps
        // atomicmarket_sales_filters_updates at distinct changed keys, so gating is
        // safe again: the backlog stays bounded while deferred and drains quickly
        // (1.6.6 work_mem keeps each call in memory) once the reader is caught up.
        this.filler.jobs.add('update_atomicmarket_sales_filters', 60, JobQueuePriority.HIGH, () =>
            runGatedDrain(
                this.filler,
                async () => (await longRunningPool.query(
                    'SELECT EXISTS(SELECT 1 FROM atomicmarket_sales_filters_updates LIMIT 1) AS has_work'
                )).rows[0]?.has_work === true,
                () => drainAtomicmarketSalesFilters(
                    longRunningPool,
                    SALES_FILTERS_BATCH_SIZE,
                    SALES_FILTERS_DRAIN_BUDGET_MS,
                    SALES_FILTERS_STATEMENT_TIMEOUT_MS,
                    SALES_FILTERS_WORK_MEM_MB,
                    // yield between batches the moment the reader falls behind (not just
                    // at tick start) so a large budget stays reader-safe - the drain
                    // releases priority instantly instead of running out its whole window
                    () => this.filler.shouldDeferDrain(),
                ),
            ));

        this.filler.jobs.add('refresh_atomicmarket_sales_filters_price', SALES_FILTERS_PRICE_REFRESH_INTERVAL_S, JobQueuePriority.LOW, async () => {
            // Reader-priority gate (same rationale as update_atomicmarket_template_prices'
            // hourly->5min move in 1.7.8): at the shorter cadence, skip the tick while the
            // reader is catching up. The clock-derived slice means a skipped slice is
            // simply refreshed on the next full cycle.
            if (this.filler.shouldDeferDrain()) {
                return;
            }
            const slice = priceRefreshSlice(Date.now(), SALES_FILTERS_PRICE_REFRESH_INTERVAL_S, SALES_FILTERS_PRICE_REFRESH_SLICES);
            await longRunningPool.query(
                'SELECT refresh_atomicmarket_sales_filters_price($1, $2)',
                [slice, SALES_FILTERS_PRICE_REFRESH_SLICES],
            );
        });

        // Queue-driven, gated, bounded stats-market recompute (2.0.10). Same
        // runGatedDrain sequencing as the other two drains: defer while the reader is
        // catching up, else a cheap EXISTS probe, else the bounded batch loop. The
        // probe measures due-ness against the reader's block time, matching the claim
        // (see STATS_MARKET_WORK_PROBE_SQL).
        //
        // On longRunningPool, not the default pool. The default pool's 30s
        // connection-level statement_timeout is what cancelled the unbounded recompute
        // on every tick; runWithWorkMem's SET LOCAL would lift that on either pool, but
        // a batch drawing a default client competes with block writes for it.
        //
        // MEDIUM shares the job queue's one-job-per-tier slot with the four mint
        // backfills, which run on the default pool with 25s budgets, so no client
        // contention follows from the tier. In steady state this drain returns
        // 'no-work' in milliseconds and costs them nothing; during a backlog the slot
        // alternates, which is the intended reader-safe degradation. What it does share
        // with the HIGH sales-filter drain and the two LOW jobs is the max-1
        // longRunningPool client, so all four serialize on it batch by batch whatever
        // tier they sit in. LOW would be worse than MEDIUM here for a specific reason:
        // every stats row this drain writes enqueues template-price work through
        // 2.0.6's trigger, so putting it in the same slot as its own downstream
        // consumer makes the two take turns instead of running back to back.
        this.filler.jobs.add('update_atomicmarket_stats_market', STATS_MARKET_DRAIN_INTERVAL_S, JobQueuePriority.MEDIUM, () =>
            runGatedDrain(
                this.filler,
                async () => (await longRunningPool.query(
                    STATS_MARKET_WORK_PROBE_SQL
                )).rows[0]?.has_work === true,
                () => drainAtomicmarketStatsMarket(
                    longRunningPool,
                    STATS_MARKET_BATCH_SIZE,
                    STATS_MARKET_DRAIN_BUDGET_MS,
                    STATS_MARKET_STATEMENT_TIMEOUT_S,
                    STATS_MARKET_WORK_MEM_MB,
                    // yield between batches the moment the reader falls behind, so the
                    // backlog waits instead of the reader
                    () => this.filler.shouldDeferDrain(),
                ),
            ));

        // Queue-driven, gated, bounded template-prices recompute (2.0.6). Same
        // runGatedDrain sequencing as the sales-filter drain: defer while the reader
        // is catching up, else a cheap EXISTS probe, else the bounded batch loop, and
        // for the same reason: an unbounded recompute holds the max-1 longRunningPool
        // client for minutes at a time, stalling block processing and queueing every
        // other maintenance job behind it. The probe measures due-ness against the
        // reader's block time, matching the claim (see TEMPLATE_PRICES_WORK_PROBE_SQL).
        //
        // LOW is a tier, not a throttle, and it buys no parallelism: this drain, the
        // sales-filter drain, the stats-market drain and the bulk price refresh all
        // draw the same max-1 longRunningPool client, so they serialize on it batch by
        // batch whatever tier they sit in. What the tier decides is which jobs take turns in the job queue's
        // one-job-per-tier slot: LOW shares that slot with the bulk price refresh (both
        // are background maintenance) and leaves the HIGH slot to the sales-filter drain.
        // Retuning DRAIN_BUDGET_MS therefore divides one client's time between the
        // long-running jobs; it does not add capacity.
        this.filler.jobs.add('update_atomicmarket_template_prices', TEMPLATE_PRICES_DRAIN_INTERVAL_S, JobQueuePriority.LOW, () =>
            runGatedDrain(
                this.filler,
                async () => (await longRunningPool.query(
                    TEMPLATE_PRICES_WORK_PROBE_SQL
                )).rows[0]?.has_work === true,
                () => drainAtomicmarketTemplatePrices(
                    longRunningPool,
                    TEMPLATE_PRICES_BATCH_SIZE,
                    TEMPLATE_PRICES_DRAIN_BUDGET_MS,
                    TEMPLATE_PRICES_STATEMENT_TIMEOUT_S,
                    TEMPLATE_PRICES_WORK_MEM_MB,
                    // yield between batches the moment the reader falls behind, so the
                    // backlog waits instead of the reader
                    () => this.filler.shouldDeferDrain(),
                ),
            ));

        this.filler.jobs.add('update_atomicmarket_template_listings', 2, JobQueuePriority.MEDIUM, () =>
            runGatedDrain(
                this.filler,
                async () => (await longRunningPool.query(`
                    SELECT NOT (value::jsonb->>'ready')::boolean
                        OR EXISTS (SELECT FROM atomicmarket_template_listing_updates) AS has_work
                    FROM dbinfo WHERE name = 'atomicmarket_template_listings'
                `)).rows[0].has_work,
                () => drainAtomicmarketTemplateListings(longRunningPool, () => this.filler.shouldDeferDrain()),
            ));

        // reconcile_atomicmarket_listings disabled 2026-04-15. This job called
        // get_table_rows on atomicmarket.{tbuyo,buyoffers,sales,auctions} every
        // 30 min as a drift canary; the upstream RPC node stopped accepting
        // the queries ("Invalid name at /v1/chain/get_table_rows") and the job
        // had been logging repeated errors ever since. Event-based filler ingest
        // is authoritative; reconcile method bodies (reconcileListings +
        // reconcileListingType) retained below for easy re-enable if we ever
        // want to reintroduce a drift check.

        return (): any => destructors.map(fn => fn());
    }

    private async reconcileListings(pool: Pool): Promise<void> {
        const lastIrreversibleBlock = this.filler.reader.lastIrreversibleBlock;

        if (!lastIrreversibleBlock) {
            return;
        }

        const configs: Array<{
            dbTable: string;
            idColumn: string;
            onChainTable: string;
            activeStates: number[];
            cancelState: number;
        }> = [
            {
                dbTable: 'atomicmarket_template_buyoffers',
                idColumn: 'buyoffer_id',
                onChainTable: 'tbuyo',
                activeStates: [TemplateBuyofferState.LISTED.valueOf()],
                cancelState: TemplateBuyofferState.CANCELED.valueOf(),
            },
            {
                dbTable: 'atomicmarket_buyoffers',
                idColumn: 'buyoffer_id',
                onChainTable: 'buyoffers',
                activeStates: [BuyofferState.PENDING.valueOf()],
                cancelState: BuyofferState.CANCELED.valueOf(),
            },
            {
                dbTable: 'atomicmarket_sales',
                idColumn: 'sale_id',
                onChainTable: 'sales',
                activeStates: [SaleState.WAITING.valueOf(), SaleState.LISTED.valueOf()],
                cancelState: SaleState.CANCELED.valueOf(),
            },
            {
                dbTable: 'atomicmarket_auctions',
                idColumn: 'auction_id',
                onChainTable: 'auctions',
                activeStates: [AuctionState.WAITING.valueOf(), AuctionState.LISTED.valueOf()],
                cancelState: AuctionState.CANCELED.valueOf(),
            },
        ];

        for (const config of configs) {
            try {
                const count = await this.reconcileListingType(config, lastIrreversibleBlock, pool);

                if (count > 0) {
                    logger.warn(`Reconciliation: marked ${count} stale entries as canceled in ${config.dbTable}`);
                }
            } catch (e) {
                logger.error(`Reconciliation failed for ${config.dbTable}: ${e.message}`);
            }
        }
    }

    private async reconcileListingType(
        config: {
            dbTable: string;
            idColumn: string;
            onChainTable: string;
            activeStates: number[];
            cancelState: number;
        },
        lastIrreversibleBlock: number,
        pool: Pool
    ): Promise<number> {
        const batchSize = 100;
        let totalReconciled = 0;
        let lastId = '0';

        while (true) {
            const dbResult = await pool.query(
                'SELECT ' + config.idColumn + ' FROM ' + config.dbTable +
                ' WHERE market_contract = $1 AND state = ANY($2) AND created_at_block <= $3 AND ' +
                config.idColumn + ' > $4 ORDER BY ' + config.idColumn + ' LIMIT $5',
                [this.args.atomicmarket_account, config.activeStates, lastIrreversibleBlock, lastId, batchSize]
            );

            if (dbResult.rows.length === 0) {
                break;
            }

            const dbIds: string[] = dbResult.rows.map((row: {[key: string]: string}) => row[config.idColumn]);
            lastId = dbIds[dbIds.length - 1];

            const onChainIds = new Set<string>();
            const minId = dbIds[0];
            const maxId = String(BigInt(dbIds[dbIds.length - 1]) + 1n);
            let lowerBound: string = minId;

            while (true) {
                const result = await this.connection.chain.rpc.get_table_rows({
                    json: true,
                    code: this.args.atomicmarket_account,
                    scope: this.args.atomicmarket_account,
                    table: config.onChainTable,
                    lower_bound: lowerBound,
                    upper_bound: maxId,
                    limit: 100,
                });

                for (const row of result.rows) {
                    onChainIds.add(String(row[config.idColumn]));
                }

                if (!result.more || result.rows.length === 0) {
                    break;
                }

                lowerBound = String(BigInt(result.rows[result.rows.length - 1][config.idColumn]) + 1n);
            }

            const staleIds = dbIds.filter(id => !onChainIds.has(id));

            if (staleIds.length > 0) {
                const now = Date.now();

                await pool.query(
                    'UPDATE ' + config.dbTable + ' SET state = $1, updated_at_time = $2 ' +
                    'WHERE market_contract = $3 AND ' + config.idColumn + ' = ANY($4) AND state = ANY($5)',
                    [config.cancelState, now, this.args.atomicmarket_account, staleIds, config.activeStates]
                );

                totalReconciled += staleIds.length;
            }
        }

        return totalReconciled;
    }
}
