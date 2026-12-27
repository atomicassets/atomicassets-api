// @ts-check
import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import eslintConfigPrettier from 'eslint-config-prettier';
import globals from 'globals';

// Type checks skip test files, so lint reports a test written for the old runner.
const oldTestLibraries = '^(mocha|chai|chai-as-promised)(/|$)';
const oldTestLibrariesMessage = 'Tests run on Vitest. Import describe, it, expect and the hooks from "vitest".';

export default tseslint.config(
    {
        ignores: [
            '**/node_modules/**',
            '**/build/**',
            '**/dist/**',
            '**/coverage/**',
            '**/.nyc_output/**',
            '**/*.d.ts',
        ],
    },
    eslint.configs.recommended,
    ...tseslint.configs.recommended,
    eslintConfigPrettier,
    {
        files: ['**/*.ts'],
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'module',
            globals: {
                ...globals.node,
                ...globals.es2022,
            },
        },
        linterOptions: {
            reportUnusedDisableDirectives: 'off',
        },
        rules: {
            '@typescript-eslint/no-explicit-any': 'off',
            '@typescript-eslint/explicit-module-boundary-types': 'off',
            '@typescript-eslint/ban-ts-comment': 'off',
            '@typescript-eslint/no-inferrable-types': 'off',
            '@typescript-eslint/no-empty-function': 'off',
            '@typescript-eslint/no-unused-vars': [
                'error',
                {
                    args: 'after-used',
                    argsIgnorePattern: '^_',
                    varsIgnorePattern: '^_',
                    caughtErrors: 'none',
                },
            ],
            '@typescript-eslint/no-duplicate-enum-values': 'off',
            '@typescript-eslint/no-require-imports': 'off',
            '@typescript-eslint/no-unsafe-function-type': 'off',
            quotes: ['error', 'single', { avoidEscape: true }],
            semi: ['error', 'always'],
            'no-async-promise-executor': 'off',
            'no-debugger': 'error',
            'prefer-const': 'error',
            'no-var': 'error',
            'no-restricted-imports': ['error', {
                patterns: [{ regex: oldTestLibraries, message: oldTestLibrariesMessage }],
            }],
            'no-restricted-syntax': ['error', {
                selector: `:matches(CallExpression[callee.name="require"], ImportExpression) > Literal[value=/${oldTestLibraries.replaceAll('/', '\\/')}/]`,
                message: oldTestLibrariesMessage,
            }, {
                // Node delivers messages between Vitest and its worker through
                // process.nextTick. A faked one drops them and the run hangs.
                selector: 'CallExpression[callee.property.name="useFakeTimers"][callee.object.name="sinon"]:not(:has(Property[key.name=/^to(Not)?Fake$/]))',
                message: 'Pass { toNotFake: ["nextTick", "queueMicrotask"] } or an explicit toFake list, or the test worker can hang.',
            }],
        },
    },
    {
        files: ['**/*.test.ts', 'test/**/*.ts'],
        rules: {
            '@typescript-eslint/no-unused-expressions': 'off',
        },
    },
);
