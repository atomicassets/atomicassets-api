import { afterAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { initAtomicMarketTest } from '../../../api/namespaces/atomicmarket/test';
import { getTemplateStatsAction } from '../../../api/namespaces/atomicmarket/handlers/stats';
import { getTestContext, getTestPostgresConfig } from '../../../utils/test';
import { OfferState } from '../atomicassets';
import { drainAtomicmarketTemplateListings } from './index';

const {client, txit} = initAtomicMarketTest();

async function drain(): Promise<void> {
    while ((await client.fetchOne('SELECT update_atomicmarket_template_listings(2) AS n')).n > 0) {
        // Exercise multiple calls on the same connection in one transaction.
    }
}

describe('compact template listings', () => {
    txit('tracks both filter drains and replaces stale rows before pagination', async () => {
        await client.createContractReader();
        const {template_id, collection_name, schema_name} = await client.createTemplate();
        const sale = await client.createFullSale({collection_name, listing_price: 42}, {template_id, schema_name});
        const request = {symbol: 'TEST', hide_unlisted_templates: 'true', include_listings: 'true'};
        const ctx = getTestContext(client);
        const compare = async (amount?: string) => {
            for (const sort of ['price', 'listing_count']) {
                const broad = await getTemplateStatsAction({...request, sort}, ctx);
                const scoped = await getTemplateStatsAction({...request, sort, collection_name, template_id}, ctx);
                expect(broad).to.deep.equal(scoped);
                expect(broad.results.length).to.equal(amount ? 1 : 0);
                if (amount) expect(broad.results[0].lowest_listing_price.amount).to.equal(amount);
            }
        };
        await client.refreshSalesFilters();
        await compare('42');
        await drain();
        await compare('42');
        await client.query('UPDATE atomicmarket_sales SET listing_price = 11 WHERE sale_id = $1', [sale.sale_id]);
        await compare('11');
        await client.query('SELECT update_atomicmarket_sales_filters_partition(1, 0, 1000)');
        await drain();
        const row = await client.fetchOne('SELECT price, listing_price FROM atomicmarket_template_listings WHERE sale_id = $1', [sale.sale_id]);
        expect(row).to.deep.equal({price: '11', listing_price: '11'});

        await client.query('SAVEPOINT offer_change');
        await client.query('UPDATE atomicassets_offers SET state = $1 WHERE offer_id = $2', [OfferState.CANCELLED, sale.offer_id]);
        await client.query('SELECT normalize_atomicmarket_sales_filters_offers()');
        await compare();
        await drain();
        await compare();
        await client.query('ROLLBACK TO SAVEPOINT offer_change');
        await compare('11');
        await client.query('DELETE FROM atomicmarket_sales_filters_listed WHERE sale_id = $1', [sale.sale_id]);
        await compare();
        await drain();
        await compare();
    });

    txit('keeps one winner per template through duplicate events, bundle changes and removal', async () => {
        await client.createContractReader();
        const first = await client.createTemplate();
        const second = await client.createTemplate({collection_name: first.collection_name});
        const asset = {template_id: first.template_id, schema_name: first.schema_name};
        const base = {collection_name: first.collection_name};
        const floor = await client.createFullSale({...base, listing_price: 2}, asset);
        const next = await client.createFullSale({...base, listing_price: 5}, asset);
        await client.refreshSalesFilters();
        await drain();
        const compare = async () => {
            const ctx = getTestContext(client);
            for (const sort of ['price', 'listing_count']) {
                for (const order of ['asc', 'desc']) {
                    const args = {symbol: 'TEST', sort, order, include_listings: 'true', hide_unlisted_templates: 'true'};
                    const broad = await getTemplateStatsAction(args, ctx);
                    const scoped = await getTemplateStatsAction({...args, collection_name: first.collection_name}, ctx);
                    // A template boundary keeps the reference on live sale probes.
                    const live = await getTemplateStatsAction({...args, lower_bound: '1'}, ctx);
                    expect(broad).to.deep.equal(live);
                    expect(scoped).to.deep.equal(live);
                }
            }
        };
        const verify = async () => {
            await compare();
            await drain();
            await compare();
        };

        await client.query(`UPDATE atomicmarket_sales_filters_listed SET filter = ARRAY[$1, $2, $2]
            WHERE market_contract = 'amtest' AND sale_id = $3`,
            ['t' + first.template_id, 't' + second.template_id, floor.sale_id]);
        await client.query('UPDATE atomicmarket_sales SET listing_price = 3 WHERE sale_id = $1', [floor.sale_id]);
        await client.query('UPDATE atomicmarket_sales SET listing_price = 4 WHERE sale_id = $1', [floor.sale_id]);
        await verify();
        await client.query('UPDATE atomicmarket_sales_filters_listed SET price = 9 WHERE sale_id = $1', [floor.sale_id]);
        await verify();
        await client.query('UPDATE atomicmarket_sales SET state = 3 WHERE sale_id = $1', [floor.sale_id]);
        await verify();
        const remaining = await client.fetchOne(`SELECT sale_id, listing_count FROM atomicmarket_template_listing_winners
            WHERE market_contract = 'amtest' AND template_id = $1`, [first.template_id]);
        expect(remaining).to.deep.equal({sale_id: String(next.sale_id), listing_count: '1'});
        await client.query('UPDATE atomicmarket_sales SET state = 3 WHERE sale_id = $1', [next.sale_id]);
        await verify();
    });

    txit('retries with pending keys if a sale closes after the clean queue probe', async () => {
        await client.createContractReader();
        const t = await client.createTemplate();
        const sale = await client.createFullSale({collection_name: t.collection_name}, {template_id: t.template_id});
        await client.refreshSalesFilters();
        await drain();
        let retried = false;
        let changed = false;
        const db = {
            fetchOne: client.fetchOne.bind(client),
            query: async (text: string, values?: any[]) => {
                const result = await client.query(text, values);
                if (!changed && text.includes('AS pending')) {
                    changed = true;
                    expect(result.rows[0].pending).to.equal(false);
                    await client.query('UPDATE atomicmarket_sales SET state = 3 WHERE sale_id = $1', [sale.sale_id]);
                }
                if (text.includes('atomicmarket_template_listings_live')) retried = true;
                return result;
            }
        };
        const page = await getTemplateStatsAction({
            symbol: 'TEST', sort: 'price', include_listings: 'true', hide_unlisted_templates: 'true'
        }, getTestContext(db));
        expect(page.results).to.be.empty;
        expect(retried).to.equal(true);
    });

    txit('resumes the initial scan and reconciles changes behind its cursor', async () => {
        await client.createContractReader();
        const t = await client.createTemplate();
        const sale = await client.createFullSale({collection_name: t.collection_name, listing_price: 7}, {template_id: t.template_id});
        await client.createFullSale({collection_name: t.collection_name, listing_price: 8}, {template_id: t.template_id});
        await client.refreshSalesFilters();
        await client.query('DELETE FROM atomicmarket_template_listing_updates');
        await client.query(`UPDATE dbinfo SET value = '{"ready":false,"market_contract":"","sale_id":-1}'
            WHERE name = 'atomicmarket_template_listings'`);
        const progress = () => client.fetchOne(`
            SELECT (value::jsonb->>'ready')::boolean AS ready, value::jsonb->>'market_contract' AS market_contract,
                value::jsonb->>'sale_id' AS sale_id
            FROM dbinfo WHERE name = 'atomicmarket_template_listings'
        `);
        await client.query('SELECT update_atomicmarket_template_listings(1)');
        const checkpoint = await progress();
        expect(checkpoint).to.deep.equal({ready: false, market_contract: 'amtest', sale_id: String(sale.sale_id)});
        await client.query('SAVEPOINT next_batch');
        await client.query('SELECT update_atomicmarket_template_listings(2)');
        expect((await progress()).ready).to.equal(true);
        await client.query('ROLLBACK TO SAVEPOINT next_batch');
        expect(await progress()).to.deep.equal(checkpoint);
        const args = {symbol: 'TEST', sort: 'price', hide_unlisted_templates: 'true', include_listings: 'true'};
        const page = await getTemplateStatsAction(args, getTestContext(client));
        expect(page.results[0].listing_count).to.equal('2');
        await client.query('DELETE FROM atomicmarket_sales WHERE sale_id = $1', [sale.sale_id]);
        await drain();
        expect((await progress()).ready).to.equal(true);
        const next = await getTemplateStatsAction(args, getTestContext(client));
        expect(next.results[0].listing_count).to.equal('1');
        expect(next.results[0].lowest_listing_price.amount).to.equal('8');
    });

    txit('skips unchanged inputs and keeps the same winner tuple when a higher price changes', async () => {
        await client.createContractReader();
        const t = await client.createTemplate();
        const create = (price: number) => client.createFullSale(
            {collection_name: t.collection_name, listing_price: price}, {template_id: t.template_id});
        await create(2);
        const sale = await create(5);
        await client.refreshSalesFilters();
        await drain();
        const tuples = () => client.fetchOne(`
            SELECT m.ctid::text AS membership, w.ctid::text AS winner, m.price, w.listing_count
            FROM atomicmarket_template_listings m
            JOIN atomicmarket_template_listing_winners w USING (market_contract, assets_contract, settlement_symbol, template_id)
            WHERE m.sale_id = $1 AND m.template_id = $2`, [sale.sale_id, t.template_id]);
        const initial = await tuples();
        await client.query('UPDATE atomicmarket_sales SET listing_price = listing_price WHERE sale_id = $1', [sale.sale_id]);
        await client.query('UPDATE atomicassets_offers SET state = state WHERE offer_id = $1', [sale.offer_id]);
        await client.query('UPDATE atomicmarket_sales_filters_listed SET price = price WHERE sale_id = $1', [sale.sale_id]);
        await client.query(`UPDATE atomicmarket_sales_filters_listed SET filter = array_append(filter, 'extra')
            WHERE sale_id = $1`, [sale.sale_id]);
        expect(await client.fetchOne('SELECT count(*)::int AS n FROM atomicmarket_template_listing_updates')).to.deep.equal({n: 0});

        // A duplicate template token triggers reconciliation but leaves membership unchanged.
        await client.query(`UPDATE atomicmarket_sales_filters_listed SET filter = array_append(filter, $1)
            WHERE sale_id = $2`, ['t' + t.template_id, sale.sale_id]);
        expect((await client.fetchOne('SELECT update_atomicmarket_template_listings(2) AS n')).n).to.equal(1);
        expect(await tuples()).to.deep.equal(initial);
        await client.query('UPDATE atomicmarket_sales_filters_listed SET price = 6 WHERE sale_id = $1', [sale.sale_id]);
        await drain();
        const changed = await tuples();
        expect(changed.price).to.equal('6');
        expect(changed.winner).to.equal(initial.winner);
        expect(changed.listing_count).to.equal('2');
    });

    txit('coalesces sale, filter and offer changes by contract without losing the latest price', async () => {
        await client.createContractReader();
        const t = await client.createTemplate();
        const sale = await client.createFullSale({collection_name: t.collection_name}, {template_id: t.template_id});
        await client.refreshSalesFilters();
        await drain();
        for (const amount of [4, 7, 9]) {
            await client.query('UPDATE atomicmarket_sales SET listing_price = $1 WHERE sale_id = $2', [amount, sale.sale_id]);
            await client.query('UPDATE atomicmarket_sales_filters_listed SET price = $1 WHERE sale_id = $2', [amount, sale.sale_id]);
            for (const state of [OfferState.CANCELLED, OfferState.PENDING]) {
                await client.query('UPDATE atomicassets_offers SET state = $1 WHERE offer_id = $2', [state, sale.offer_id]);
            }
        }
        await client.query("SELECT enqueue_atomicmarket_template_listing('another', $1, false)", [sale.sale_id]);
        expect(await client.fetchOne(`SELECT count(*)::int AS n, count(DISTINCT revision)::int AS versions
            FROM atomicmarket_template_listing_updates`)).to.deep.equal({n: 3, versions: 1});
        await drain();
        expect(await client.fetchOne(`SELECT price, listing_count FROM atomicmarket_template_listing_winners
            WHERE template_id = $1`, [t.template_id])).to.deep.equal({price: '9', listing_count: '1'});
    });

    txit('falls back to live data on slot wrap and repairs vanished sales in bounded batches', async () => {
        await client.createContractReader();
        const t = await client.createTemplate();
        const create = (price: number) => client.createFullSale(
            {collection_name: t.collection_name, listing_price: price}, {template_id: t.template_id});
        const floor = await create(2);
        await create(7);
        await client.refreshSalesFilters();
        await drain();
        await client.query('ALTER TABLE atomicmarket_template_listing_updates ALTER COLUMN id RESTART WITH 1');
        await client.query('ALTER TABLE atomicmarket_template_listing_updates ALTER COLUMN id SET MAXVALUE 2');
        await client.query("SELECT enqueue_atomicmarket_template_listing('other', n, false) FROM generate_series(1, 2) n");
        const args = {symbol: 'TEST', sort: 'price', include_listings: 'true', hide_unlisted_templates: 'true'};
        let changed = false;
        const db = {
            fetchOne: client.fetchOne.bind(client),
            query: async (text: string, values?: any[]) => {
                const result = await client.query(text, values);
                if (!changed && text.includes('AS pending')) {
                    changed = true;
                    await client.query('DELETE FROM atomicmarket_sales_filters_listed WHERE sale_id = $1', [floor.sale_id]);
                }
                return result;
            }
        };
        const check = async () => {
            const page = await getTemplateStatsAction(args, getTestContext(db));
            expect(page.results[0].lowest_listing_price.amount).to.equal('7');
            expect(page.results[0].listing_count).to.equal('1');
        };
        await check();
        expect(await client.fetchOne(`SELECT count(*)::int AS n, min(id)::int AS first
            FROM atomicmarket_template_listing_updates`)).to.deep.equal({n: 3, first: 0});
        await client.query('SAVEPOINT repair');
        for (let i = 0; i < 3; i++) await client.query('SELECT update_atomicmarket_template_listings(1)');
        await check();
        await client.query('ROLLBACK TO SAVEPOINT repair');
        await drain();
        await check();
        expect(await client.fetchOne('SELECT count(*)::int AS n FROM atomicmarket_template_listings')).to.deep.equal({n: 1});
    });

    it('keeps a key re-touched by an uncommitted writer during acknowledgement', async () => {
        const pool = new Pool(getTestPostgresConfig());
        const writer = await pool.connect();
        const enqueue = "SELECT enqueue_atomicmarket_template_listing('latetest', 1, false)";
        try {
            await drainAtomicmarketTemplateListings(pool, () => false);
            await pool.query(enqueue);
            await writer.query('BEGIN');
            await writer.query(enqueue);
            expect(await drainAtomicmarketTemplateListings(pool, () => false)).to.equal(0);
            await writer.query('COMMIT');
            expect(await drainAtomicmarketTemplateListings(pool, () => false)).to.equal(1);
        } finally {
            await writer.query('ROLLBACK');
            writer.release();
            await pool.query("DELETE FROM atomicmarket_template_listing_updates WHERE market_contract = 'latetest'");
            await pool.end();
        }
    });

    it('does not acknowledge a newer commit after claiming a key', async () => {
        const pool = new Pool(getTestPostgresConfig());
        const writer = await pool.connect();
        const worker = await pool.connect();
        const enqueue = "SELECT enqueue_atomicmarket_template_listing('latetest', 1, false)";
        try {
            await drainAtomicmarketTemplateListings(pool, () => false);
            await pool.query(enqueue);
            const pid = (await worker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
            await writer.query('BEGIN');
            // Hold the worker at the membership DELETE, after its queue snapshot.
            await writer.query('LOCK TABLE atomicmarket_template_listings IN SHARE MODE');
            const batch = worker.query('SELECT update_atomicmarket_template_listings(1) AS n');
            const deadline = Date.now() + 5000;
            while (!(await writer.query(
                'SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked', [pid]
            )).rows[0].blocked) {
                if (Date.now() > deadline) throw new Error('Worker did not reach the membership update');
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            await writer.query(enqueue);
            await writer.query('COMMIT');
            expect((await batch).rows[0].n).to.equal(0);
            expect(await drainAtomicmarketTemplateListings(pool, () => false)).to.equal(1);
        } finally {
            await writer.query('ROLLBACK');
            writer.release();
            worker.release();
            await pool.query("DELETE FROM atomicmarket_template_listing_updates WHERE market_contract = 'latetest'");
            await pool.end();
        }
    });

    it('yields between committed batches and does not skip a late commit with a lower ID', async () => {
        const pool = new Pool(getTestPostgresConfig());
        const writer = await pool.connect();
        const enqueue = 'INSERT INTO atomicmarket_template_listing_updates (market_contract, sale_id) VALUES (\'latetest\', 1)';
        try {
            await drainAtomicmarketTemplateListings(pool, () => false);
            await writer.query('BEGIN');
            await writer.query(enqueue);
            await pool.query(`INSERT INTO atomicmarket_template_listing_updates (market_contract, sale_id)
                SELECT 'latetest', n FROM generate_series(2, 1002) n`);
            expect(await drainAtomicmarketTemplateListings(pool, () => true)).to.equal(1000);
            await writer.query('COMMIT');
            expect(await drainAtomicmarketTemplateListings(pool, () => false)).to.equal(2);
        } finally {
            await writer.query('ROLLBACK');
            writer.release();
            await pool.query("DELETE FROM atomicmarket_template_listing_updates WHERE market_contract = 'latetest'");
            await pool.end();
        }
    });

    afterAll(async () => await client.end());
});
