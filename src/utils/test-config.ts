import PostgresConnection from '../connections/postgres';

// PostgreSQL silently truncates longer names, which could cut off a _test suffix.
const MAX_DATABASE_NAME_LENGTH = 63;

/** Test commands may only initialize or connect to an explicit local test DB. */
export function getTestPostgresConfig() {
    const host = process.env.POSTGRES_TEST_HOST;
    const database = process.env.POSTGRES_TEST_DATABASE;

    if (!['localhost', '127.0.0.1', '::1'].includes(host)
        || !database || database.length > MAX_DATABASE_NAME_LENGTH
        || !/^(test[_-][a-z0-9_-]+|[a-z0-9_-]+[_-]test)$/.test(database)) {
        throw new Error('Set POSTGRES_TEST_HOST to a loopback address and POSTGRES_TEST_DATABASE to a dedicated test_* or *_test database. Operator connection configs are never used.');
    }

    return {
        host,
        port: Number(process.env.POSTGRES_TEST_PORT || 5432),
        user: process.env.POSTGRES_TEST_USER || 'root',
        password: process.env.POSTGRES_TEST_PASSWORD || 'testpassword',
        database,
    };
}

/**
 * Drops and recreates the configured test database. Takes no arguments, so the
 * loopback and name checks above always run before the DROP. A database that
 * still has other connections is left alone and the call fails.
 */
export async function recreateTestDatabase(): Promise<void> {
    const { host, port, user, password, database } = getTestPostgresConfig();
    const maintenance = new PostgresConnection(host, port, user, password, 'postgres');

    try {
        await maintenance.pool.query(`DROP DATABASE IF EXISTS "${database}"`);
        await maintenance.pool.query(`CREATE DATABASE "${database}"`);
    } finally {
        await maintenance.end();
    }
}
