import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTestPostgresConfig, recreateTestDatabase } from './test-config';

describe('recreateTestDatabase', () => {
    const config = getTestPostgresConfig();
    const testDatabase = `test_recreate_${process.pid}`;
    const otherDatabase = `recreate_guard_${process.pid}`;
    const admin = new Client({ ...config, database: 'postgres' });

    async function withClient<T>(database: string, fn: (client: Client) => Promise<T>): Promise<T> {
        const client = new Client({ ...config, database });
        await client.connect();
        try {
            return await fn(client);
        } finally {
            await client.end();
        }
    }

    const createMarker = (database: string) => withClient(database, client => client.query('CREATE TABLE marker ()'));
    const hasMarker = (database: string) => withClient(database, async client => {
        const { rows } = await client.query('SELECT to_regclass(\'public.marker\') IS NOT NULL AS found');
        return rows[0].found;
    });

    beforeAll(() => admin.connect());

    beforeEach(() => {
        vi.stubEnv('POSTGRES_TEST_DATABASE', testDatabase);
    });

    afterEach(async () => {
        vi.unstubAllEnvs();
        await admin.query(`DROP DATABASE IF EXISTS "${testDatabase}"`);
        await admin.query(`DROP DATABASE IF EXISTS "${otherDatabase}"`);
    });

    afterAll(() => admin.end());

    it('creates a missing test database and empties an existing one', async () => {
        await recreateTestDatabase();
        await createMarker(testDatabase);

        await recreateTestDatabase();

        expect(await hasMarker(testDatabase)).toBe(false);
    });

    it('leaves a database without a test name untouched', async () => {
        await admin.query(`CREATE DATABASE "${otherDatabase}"`);
        await createMarker(otherDatabase);
        vi.stubEnv('POSTGRES_TEST_DATABASE', otherDatabase);

        await expect(recreateTestDatabase()).rejects.toThrow('dedicated');

        expect(await hasMarker(otherDatabase)).toBe(true);
    });

    it('leaves a test database that is in use untouched', async () => {
        await recreateTestDatabase();
        await createMarker(testDatabase);

        await withClient(testDatabase, async () => {
            await expect(recreateTestDatabase()).rejects.toThrow('being accessed by other users');
        });

        expect(await hasMarker(testDatabase)).toBe(true);
    });
});
