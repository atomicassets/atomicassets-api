import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import { Client, Pool } from 'pg';

import { getTestPostgresConfig } from '../utils/test';
import { runDeferredSql } from './upgrade-db';

const MIGRATIONS = `${__dirname}/../../definitions/migrations`;
const CONTRACT = 'valueidxtest';

const OLD_INDEXES = [
    'atomicassets_collections_name', 'atomicassets_templates_mutable_name', 'atomicassets_templates_name',
    'atomictools_links_key_full',
];
const NEW_INDEXES = [
    'atomicassets_collections_name_gin', 'atomicassets_templates_mutable_name_gin', 'atomicassets_templates_name_gin',
    'atomictools_links_key_data',
];

const read = (file: string): string => fs.readFileSync(`${MIGRATIONS}/${file}`, { encoding: 'utf8' });

// Every case runs in one transaction that is rolled back, so the shared test
// database keeps its schema and its rows.
describe('migration 2.0.15 name and link key indexes', () => {
    let client: Client;

    // The deferred statements as the runner sees them, in a form a transaction accepts.
    const readDeferred = (file: string): string => read(file).replace(/\bCONCURRENTLY\b/g, '');

    async function indexes(): Promise<string[]> {
        const { rows } = await client.query(
            'SELECT indexname FROM pg_indexes WHERE schemaname = \'public\' AND indexname = ANY($1) ORDER BY 1',
            [[...OLD_INDEXES, ...NEW_INDEXES]]
        );

        return rows.map(row => row.indexname);
    }

    async function insertRows(): Promise<void> {
        await client.query('SET LOCAL session_replication_role = replica');
        await client.query(
            `INSERT INTO atomicassets_collections (contract, collection_name, author, allow_notify, authorized_accounts,
                notify_accounts, market_fee, data, created_at_block, created_at_time)
            VALUES ($1, 'valueidxcol', 'author', true, '{}', '{}', 0, '{"name":"Golden Dragons"}', 1, 1)`,
            [CONTRACT]
        );
        await client.query(
            `INSERT INTO atomicassets_templates (contract, template_id, collection_name, schema_name, transferable, burnable,
                max_supply, issued_supply, immutable_data, mutable_data, created_at_block, created_at_time)
            VALUES ($1, 1, 'valueidxcol', 'schema', true, true, 0, 0, '{"name":"Golden Dragon"}', '{"name":"Silver Wing"}', 1, 1)`,
            [CONTRACT]
        );
        await client.query(
            `INSERT INTO atomictools_links (tools_contract, link_id, assets_contract, creator, state, key_type, key_data, memo,
                updated_at_block, updated_at_time, created_at_block, created_at_time)
            VALUES ($1, 1, 'assets', 'creator', 1, 0, '\\x0102', '', 1, 1, 1, 1)`,
            [CONTRACT]
        );
    }

    async function restoreOldIndexes(): Promise<void> {
        for (const index of NEW_INDEXES) {
            await client.query(`DROP INDEX ${index}`);
        }

        await client.query(read('1.3.7/atomicassets.sql'));
        await client.query(readDeferred('2.0.8/atomicassets-deferred.sql'));
        await client.query(read('1.2.5/atomictools.sql'));
    }

    beforeAll(async () => {
        client = new Client(getTestPostgresConfig());
        await client.connect();
    });

    afterAll(async () => {
        await client.end();
    });

    beforeEach(async () => {
        await client.query('BEGIN');
        await client.query('SET LOCAL session_replication_role = replica');
        await client.query('DELETE FROM atomicassets_templates');
        await client.query('DELETE FROM atomicassets_collections');
        await client.query('DELETE FROM atomictools_links');
    });

    afterEach(async () => {
        await client.query('ROLLBACK');
    });

    it('leaves only the new indexes in a fresh database', async () => {
        expect(await indexes()).to.deep.equal(NEW_INDEXES);
    });

    it('exchanges the indexes of empty tables without the deferred files', async () => {
        await restoreOldIndexes();
        expect(await indexes()).to.deep.equal(OLD_INDEXES);

        await client.query(read('2.0.15/atomicassets.sql'));
        await client.query(read('2.0.15/atomictools.sql'));

        expect(await indexes()).to.deep.equal(NEW_INDEXES);
    });

    it('leaves tables with rows to the deferred files, which can run twice', async () => {
        await restoreOldIndexes();
        await insertRows();

        await client.query(read('2.0.15/atomicassets.sql'));
        await client.query(read('2.0.15/atomictools.sql'));
        expect(await indexes()).to.deep.equal(OLD_INDEXES);

        for (let i = 0; i < 2; i++) {
            await client.query(readDeferred('2.0.15/atomicassets-deferred.sql'));
            await client.query(readDeferred('2.0.15/atomictools-deferred.sql'));
            expect(await indexes()).to.deep.equal(NEW_INDEXES);
        }
    });

    it('serves the conditions of the API', async () => {
        await insertRows();
        await client.query('SET LOCAL enable_seqscan = off');
        await client.query('SET LOCAL enable_indexscan = off');

        const cases: Array<[string, string[], number]> = [
            ['SELECT FROM atomicassets_templates WHERE immutable_data->>\'name\' ILIKE \'%dragon%\' OR mutable_data->>\'name\' ILIKE \'%dragon%\'',
                ['atomicassets_templates_name_gin', 'atomicassets_templates_mutable_name_gin'], 1],
            ['SELECT FROM atomicassets_templates WHERE \'silver\' <% (immutable_data->>\'name\') OR \'silver\' <% (mutable_data->>\'name\')',
                ['atomicassets_templates_name_gin', 'atomicassets_templates_mutable_name_gin'], 1],
            ['SELECT FROM atomicassets_templates WHERE (immutable_data->>\'name\') %> \'golden\'', ['atomicassets_templates_name_gin'], 1],
            [`SELECT FROM atomicassets_collections collection
                WHERE 'golden' <% (collection.collection_name || ' ' || COALESCE(collection.data->>'name', ''))`,
            ['atomicassets_collections_name_gin'], 1],
            ['SELECT FROM atomictools_links WHERE key_type = 0 AND key_data = \'\\x0102\'', ['atomictools_links_key_data'], 1],
            ['SELECT FROM atomictools_links WHERE key_type = 1 AND key_data = \'\\x0102\'', ['atomictools_links_key_data'], 0],
        ];

        for (const [query, expected, count] of cases) {
            const plan = (await client.query('EXPLAIN ' + query)).rows.map(row => row['QUERY PLAN']).join('\n');

            for (const index of expected) {
                expect(plan, query).to.include(index + ' ');
            }

            expect((await client.query(query)).rowCount, query).to.equal(count);
        }
    });
});

// The concurrent statements refuse a transaction, so these cases work on copies
// of the tables in a schema of their own.
describe('migration 2.0.15 with an invalid prebuilt index', () => {
    const SCHEMA = 'valueidx_invalid';
    const FILES: Array<[string, string, string, string]> = [
        ['atomicassets', 'atomicassets_templates', 'atomicassets_templates_name_gin', 'atomicassets_templates_name'],
        ['atomicassets', 'atomicassets_templates', 'atomicassets_templates_mutable_name_gin', 'atomicassets_templates_mutable_name'],
        ['atomicassets', 'atomicassets_collections', 'atomicassets_collections_name_gin', 'atomicassets_collections_name'],
        ['atomictools', 'atomictools_links', 'atomictools_links_key_data', 'atomictools_links_key_full'],
    ];
    let pool: Pool;

    const deferredStatements = (handler: string): string[] =>
        read(`2.0.15/${handler}-deferred.sql`).replace(/--[^\n]*/g, '').split(';').map(stmt => stmt.trim()).filter(Boolean);

    async function indexState(): Promise<Record<string, string>> {
        const { rows } = await pool.query(
            `SELECT c.relname AS name, a.amname || CASE WHEN i.indisvalid THEN '' ELSE ' invalid' END AS state
            FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_am a ON a.oid = c.relam
            WHERE c.relnamespace = to_regnamespace($1)`, [SCHEMA]
        );

        return Object.fromEntries(rows.map(row => [row.name, row.state]));
    }

    // A unique build over two equal keys fails and leaves its index behind.
    async function leaveInvalidIndex(table: string, index: string): Promise<void> {
        await expect(pool.query(`CREATE UNIQUE INDEX CONCURRENTLY ${index} ON ${table} ((1))`)).rejects.toThrow(/could not create unique index/);
        expect((await indexState())[index]).to.equal('btree invalid');
    }

    beforeAll(() => {
        pool = new Pool({ ...getTestPostgresConfig(), max: 1, options: `-c search_path=${SCHEMA},public` });
    });

    afterAll(async () => {
        await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
        await pool.end();
    });

    beforeEach(async () => {
        await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
        await pool.query(`CREATE SCHEMA ${SCHEMA}`);

        for (const table of ['atomicassets_templates', 'atomicassets_collections', 'atomictools_links']) {
            await pool.query(`CREATE TABLE ${SCHEMA}.${table} (LIKE public.${table})`);
            const { rows } = await pool.query(
                'SELECT attname FROM pg_attribute WHERE attrelid = to_regclass($1) AND attnum > 0 AND attnotnull', [`${SCHEMA}.${table}`]
            );

            for (const { attname } of rows) {
                await pool.query(`ALTER TABLE ${table} ALTER COLUMN ${attname} DROP NOT NULL`);
            }

            await pool.query(`INSERT INTO ${table} DEFAULT VALUES`);
            await pool.query(`INSERT INTO ${table} DEFAULT VALUES`);
        }

        await pool.query('CREATE INDEX atomicassets_templates_name ON atomicassets_templates USING gist ((immutable_data->>\'name\') gist_trgm_ops)');
        await pool.query('CREATE INDEX atomicassets_templates_mutable_name ON atomicassets_templates USING gist ((mutable_data->>\'name\') gist_trgm_ops)');
        await pool.query('CREATE INDEX atomicassets_collections_name ON atomicassets_collections USING gist ((data->>\'name\') gist_trgm_ops)');
        await pool.query('CREATE INDEX atomictools_links_key_full ON atomictools_links (key_type, key_data)');
    });

    for (const [handler, table, index, replaced] of FILES) {
        it(`builds ${index} again before it drops ${replaced}`, async () => {
            await leaveInvalidIndex(table, index);
            await runDeferredSql(pool, read(`2.0.15/${handler}-deferred.sql`));

            const state = await indexState();
            expect(state[index]).to.equal(handler === 'atomictools' ? 'hash' : 'gin');
            expect(state).to.not.have.property(replaced);
        });

        it(`keeps ${replaced} when the file runs by hand and ${index} is invalid`, async () => {
            await leaveInvalidIndex(table, index);
            const run = async (): Promise<void> => {
                for (const statement of deferredStatements(handler)) {
                    await pool.query(statement);
                }
            };

            await expect(run()).rejects.toThrow(`Index ${index} is missing or invalid`);
            expect(await indexState()).to.include({ [index]: 'btree invalid', [replaced]: handler === 'atomictools' ? 'btree' : 'gist' });
        });

        it(`replaces an invalid ${index} on an empty table`, async () => {
            await leaveInvalidIndex(table, index);

            // The copies need every new index, or a DROP by name reaches the public tables.
            for (const statement of deferredStatements(handler).filter(stmt => stmt.startsWith('CREATE'))) {
                await pool.query(statement);
            }

            await pool.query(`TRUNCATE ${FILES.filter(file => file[0] === handler).map(file => file[1]).join(', ')}`);
            // TRUNCATE rebuilds the index and marks it valid, so mark it again.
            await pool.query('UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass($1)', [index]);
            await pool.query(read(`2.0.15/${handler}.sql`));

            const state = await indexState();
            expect(state[index]).to.equal(handler === 'atomictools' ? 'hash' : 'gin');
            expect(state).to.not.have.property(replaced);
        });
    }
});
