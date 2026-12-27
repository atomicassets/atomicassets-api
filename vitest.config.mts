import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        // Each file gets a fresh module environment. Tests inside a file run
        // in order.
        pool: 'forks',
        isolate: true,
        maxConcurrency: 1,
        sequence: { concurrent: false, hooks: 'list' },
        coverage: {
            provider: 'v8',
            include: ['src/**/*.ts'],
            exclude: ['src/**/*.test.ts', 'src/**/test.ts', 'src/**/test-helper.ts', 'src/**/effective-mint-suite.ts', 'src/utils/test-config.ts', 'src/types/**'],
            reporter: ['text', 'html', 'lcov', 'json'],
        },
        projects: [
            {
                extends: true,
                test: {
                    name: 'unit',
                    environment: 'node',
                    setupFiles: ['./test/setup.ts'],
                    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
                    exclude: ['src/**/*.integration.test.ts'],
                    // Unit files share no external state, so they run in parallel.
                    fileParallelism: true,
                    sequence: { groupOrder: 0 },
                    testTimeout: 5_000,
                    hookTimeout: 5_000,
                },
            },
            {
                extends: true,
                test: {
                    name: 'integration',
                    environment: 'node',
                    setupFiles: ['./test/setup.ts'],
                    include: ['src/**/*.integration.test.ts'],
                    // Files share one database and take advisory locks, so they
                    // run one at a time, after the unit project.
                    fileParallelism: false,
                    sequence: { groupOrder: 1 },
                    testTimeout: 30_000,
                    hookTimeout: 30_000,
                },
            },
        ],
    },
});
