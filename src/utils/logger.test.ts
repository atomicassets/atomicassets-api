import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as sinon from 'sinon';
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createLogger } from './logger';

function capture(level = 'debug', production = true) {
    const output: string[] = [];
    const errors: string[] = [];
    const logger = createLogger({
        level, production,
        output: { write: line => output.push(line) },
        errorOutput: { write: line => errors.push(line) }
    });
    return { logger, output, errors, records: () => output.map(line => JSON.parse(line)) };
}

describe('Pino logger', () => {
    it('preserves message-first Errors, Error-first calls, stack, cause and custom properties', () => {
        const { logger, records, errors } = capture();
        const error = Object.assign(new Error('query failed', { cause: new Error('connection lost') }), { code: 'XX000' });
        logger.error(error, { reader: 'test' }, 'extra context');
        logger.warn('retrying', error);
        const [first, second] = records();
        expect(first.msg).to.equal('query failed');
        expect(first.err.stack).to.contain('connection lost');
        expect(first.err.code).to.equal('XX000');
        expect(first.metadata).to.deep.equal([{ reader: 'test' }, 'extra context']);
        expect(second.msg).to.equal('retrying');
        expect(second.err.stack).to.contain('query failed');
        expect(errors).to.have.length(1);
    });

    it('writes an Error argument once and keeps the arguments around it', () => {
        const { logger, records } = capture();
        const error = new Error('failed');
        logger.error('only', error);
        logger.error('around', 1, error, { reader: 'test' });
        const [only, around] = records();
        expect(only.err.message).to.equal('failed');
        expect(only).not.to.have.property('metadata');
        expect(around.err.message).to.equal('failed');
        expect(around.metadata).to.deep.equal([1, { reader: 'test' }]);
    });

    it('keeps nested SQL errors, arrays, primitives and all extra arguments', () => {
        const { logger, records } = capture();
        logger.error('SQL failed', { queryText: 'select $1', values: [123], error: new Error('bad query') });
        logger.info('event', [1, 2], null, false, 0, 'tail');
        logger.info('values', [1, 2]);
        const [sql, event, values] = records();
        expect(sql.metadata.error.stack).to.contain('bad query');
        expect(sql.metadata.values).to.deep.equal([123]);
        expect(event.metadata).to.deep.equal([[1, 2], null, false, 0, 'tail']);
        expect(values.metadata).to.deep.equal([1, 2]);
    });

    it('keeps object-first diagnostics and protects reserved record fields', () => {
        const { logger, records } = capture();
        logger.error({ msg: 'external', level: 0, time: 0, error: new Error('failed') });
        const [record] = records();
        expect(record.msg).to.equal('Log event');
        expect(record.level).to.equal('error');
        expect(record.time).to.be.greaterThan(0);
        expect(record.metadata.msg).to.equal('external');
        expect(record.metadata.error.message).to.equal('failed');
    });

    it('serializes circular metadata and native values without mutating them', () => {
        const { logger, records } = capture();
        const metadata: any = { date: new Date('2026-01-01'), buffer: Buffer.from([1]), count: 2n };
        metadata.self = metadata;
        logger.info('metadata', metadata);
        const [record] = records();
        expect(record.metadata.self).to.equal('[Circular]');
        expect(record.metadata.date).to.equal('2026-01-01T00:00:00.000Z');
        expect(record.metadata.buffer.data).to.deep.equal([1]);
        expect(record.metadata.count).to.equal(2);
        expect(metadata.self).to.equal(metadata);
    });

    it('logs the message and the stack when a value cannot be serialized', () => {
        const { logger, records, errors } = capture();
        const frozen = Object.freeze(new Error('frozen failure'));
        const hostile = new Error('hidden');
        Object.defineProperty(hostile, 'message', { get: () => { throw new Error('getter failed'); } });
        const calls = [
            () => logger.error('query failed', frozen, { get value() { throw new Error('getter failed'); } }),
            () => logger.error(frozen),
            () => logger.error('text only', { get value() { throw new Error('getter failed'); } }),
            () => logger.error(hostile),
        ];
        for (const call of calls) expect(call).not.to.throw();

        const [withError, frozenOnly, textOnly, unreadable, ...rest] = records();
        expect(withError.msg).to.equal('query failed');
        expect(withError.err.message).to.equal('frozen failure');
        expect(withError.err.stack).to.contain('frozen failure');
        expect(withError.log_failure).to.be.a('string');
        expect(frozenOnly.msg).to.equal('frozen failure');
        expect(frozenOnly.err.stack).to.contain('frozen failure');
        expect(textOnly.msg).to.equal('text only');
        expect(textOnly.log_failure).to.contain('getter failed');
        expect(unreadable.level).to.equal('error');
        expect(rest).to.deep.equal([]);
        expect(errors).to.have.length(4);
    });

    it('caps production output at info and writes only errors to the error sink', () => {
        const { logger, records, errors } = capture('debug');
        expect(logger.isLevelEnabled('debug')).to.equal(false);
        logger.debug('disabled');
        logger.info('info');
        logger.warn('warning');
        logger.error('error');
        expect(records().map(record => record.level)).to.deep.equal(['info', 'warn', 'error']);
        expect(errors.map(line => JSON.parse(line).level)).to.deep.equal(['error']);
        expect(errors.map(line => JSON.parse(line).msg)).to.deep.equal(['error']);
    });

    it('does no metadata traversal when debug is disabled', () => {
        const { logger, output } = capture('info');
        const metadata = { get expensive() { throw new Error('must not evaluate'); } };
        expect(() => logger.debug('disabled', metadata)).not.to.throw();
        expect(output).to.have.length(0);
    });

    it('respects stricter production levels and silent, including the error sink', () => {
        const warn = capture('warn');
        warn.logger.info('disabled');
        warn.logger.warn('enabled');
        expect(warn.records().map(record => record.msg)).to.deep.equal(['enabled']);
        const silent = capture('silent');
        silent.logger.error('disabled');
        expect(silent.output).to.have.length(0);
        expect(silent.errors).to.have.length(0);
    });

    for (const level of ['silly', 'DEBUG']) {
        it(`accepts the legacy level ${level} in development`, () => {
            const { logger, records } = capture(level, false);
            expect(logger.isLevelEnabled('debug')).to.equal(true);
            logger.debug('enabled');
            expect(records()[0].level).to.equal('debug');
        });
    }

    for (const level of ['verbose', 'http']) {
        it(`preserves the legacy ${level} threshold between info and debug`, () => {
            const { logger, records } = capture(level, false);
            expect(logger.isLevelEnabled('debug')).to.equal(false);
            logger.debug('disabled');
            logger.info('enabled');
            expect(records().map(record => record.level)).to.deep.equal(['info']);
        });
    }

    it('falls back to info for an invalid level', () => {
        const { logger } = capture('unknown', false);
        expect(logger.isLevelEnabled('info')).to.equal(true);
        expect(logger.isLevelEnabled('debug')).to.equal(false);
    });

    for (const production of [true, false]) {
        it(`uses ${production ? 'JSON' : 'pretty'} stdout and appends durable JSON errors before process.exit`, () => {
            const directory = mkdtempSync(join(tmpdir(), 'atomicassets-logger-'));
            try {
                const entry = resolve(__dirname, 'logger.ts');
                const register = require.resolve('@swc-node/register');
                const script = `const logger = require(${JSON.stringify(entry)}).default; logger.error(new Error('exit diagnostic')); process.exit(0);`;
                for (let i = 0; i < 2; i++) {
                    const child = spawnSync(process.execPath, ['--require', register, '-e', script], {
                        cwd: directory, encoding: 'utf8',
                        env: { ...process.env, NODE_ENV: production ? 'production' : 'development', LOG_LEVEL: 'info' }
                    });
                    expect(child.status, child.stderr).to.equal(0);
                    if (production) expect(JSON.parse(child.stdout).err.stack).to.contain('exit diagnostic');
                    else expect(child.stdout).to.contain('ERROR').and.contain('exit diagnostic');
                }
                const records = readFileSync(join(directory, 'logs/error.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
                expect(records).to.have.length(2);
                expect(records[0].err.stack).to.contain('exit diagnostic');
                expect(records[0].level).to.equal('error');
            } finally {
                rmSync(directory, { recursive: true, force: true });
            }
        });
    }

    describe('best-effort error file', () => {
        let directory: string;
        beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'atomicassets-logger-')); });
        afterEach(() => {
            sinon.restore();
            rmSync(directory, { recursive: true, force: true });
        });

        function withFile(errorFile: string, level = 'info') {
            const output: string[] = [];
            const logger = createLogger({
                level, production: true, errorFile, output: { write: line => output.push(line) }
            });
            return { logger, records: () => output.map(line => JSON.parse(line)) };
        }

        function diskFull() {
            return Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
        }

        // Both cases fail for root as well, unlike a mode-bit check.
        const unusable: Record<string, () => string> = {
            'the directory cannot be created': () => {
                writeFileSync(join(directory, 'logs'), '');
                return join(directory, 'logs', 'error.log');
            },
            'the file cannot be opened': () => {
                mkdirSync(join(directory, 'error.log'));
                return join(directory, 'error.log');
            }
        };

        for (const [name, prepare] of Object.entries(unusable)) {
            it(`keeps logging to stdout with one warning when ${name}`, () => {
                const file = prepare();
                const { logger, records } = withFile(file);
                expect(records()).to.have.length(1);
                const failure = new Error('original failure');
                expect(() => { logger.error('first', failure); logger.error('second'); }).not.to.throw();
                const [warning, first, second, ...rest] = records();
                expect(warning.level).to.equal('warn');
                expect(warning.msg).to.contain(file);
                expect(warning.err.code).to.be.a('string');
                expect(first.err.message).to.equal('original failure');
                expect(second.msg).to.equal('second');
                expect(rest).to.deep.equal([]);
            });
        }

        it('shows the warning at LOG_LEVEL=error and stays quiet at silent', () => {
            const file = unusable['the file cannot be opened']();
            expect(withFile(file, 'error').records().map(record => record.level)).to.deep.equal(['warn']);
            expect(withFile(file, 'silent').records()).to.deep.equal([]);
        });

        it('starts writing the file once the path becomes usable', () => {
            const file = unusable['the file cannot be opened']();
            const { logger, records } = withFile(file);
            rmSync(file, { recursive: true });
            logger.error('recovered');
            expect(JSON.parse(readFileSync(file, 'utf8')).msg).to.equal('recovered');
            expect(records().map(record => record.level)).to.deep.equal(['warn', 'error']);
        });

        it('survives write errors with one warning and resumes when space returns', () => {
            const file = join(directory, 'error.log');
            const { logger, records } = withFile(file);
            logger.error('before');
            const write = sinon.stub(fs, 'writeSync').throws(diskFull());
            expect(() => { logger.error('during 1', new Error('original failure')); logger.error('during 2'); }).not.to.throw();
            write.restore();
            logger.error('after');
            expect(records().filter(record => record.level === 'warn')).to.have.length(1);
            const errors = records().filter(record => record.level === 'error');
            expect(errors.map(record => record.msg)).to.deep.equal(['before', 'during 1', 'during 2', 'after']);
            expect(errors[1].err.message).to.equal('original failure');
            const stored = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
            expect(stored.map(record => record.msg)).to.deep.equal(['before', 'after']);
        });

        it('opens the path again after a failed write', () => {
            const file = join(directory, 'error.log');
            const { logger } = withFile(file);
            logger.error('before');
            renameSync(file, file + '.1');
            const write = sinon.stub(fs, 'writeSync').throws(Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' }));
            const close = sinon.spy(fs, 'closeSync');
            logger.error('during');
            write.restore();
            expect(close.callCount).to.equal(1);
            close.restore();
            logger.error('after');
            expect(JSON.parse(readFileSync(file + '.1', 'utf8')).msg).to.equal('before');
            expect(JSON.parse(readFileSync(file, 'utf8')).msg).to.equal('after');
        });

        it('starts a new line in a file that an earlier process left mid-line', () => {
            const file = join(directory, 'error.log');
            writeFileSync(file, '{"msg":"cut');
            withFile(file).logger.error('first');
            withFile(file).logger.error('second');
            const [cut, ...lines] = readFileSync(file, 'utf8').trim().split('\n');
            expect(cut).to.equal('{"msg":"cut');
            expect(lines.map(line => JSON.parse(line).msg)).to.deep.equal(['first', 'second']);
        });

        it('does not wait for a reader when the path is a pipe', ({ skip }) => {
            const file = join(directory, 'error.log');
            if (spawnSync('mkfifo', [file]).status !== 0) skip();
            // A child process, since a blocked open would also block the test runner.
            const script = `const { createLogger } = require(${JSON.stringify(resolve(__dirname, 'logger.ts'))});
                createLogger({ production: true, errorFile: ${JSON.stringify(file)} }).error('kept');`;
            const child = spawnSync(process.execPath, ['--require', require.resolve('@swc-node/register'), '-e', script], {
                cwd: directory, encoding: 'utf8', timeout: 20_000, env: { ...process.env, NODE_ENV: 'production', LOG_LEVEL: 'info' }
            });
            expect(child.status, child.stderr).to.equal(0);
            expect(child.stdout).to.contain('Cannot write').and.contain('kept');
        });

        it('completes short writes and keeps a record cut off by a full disk on its own line', () => {
            const file = join(directory, 'error.log');
            const { logger } = withFile(file);
            const original = fs.writeSync as (fd: number, data: Buffer, offset?: number, length?: number) => number;
            let calls = 0;
            const write = sinon.stub(fs, 'writeSync').callsFake(((fd: number, data: Buffer, offset = 0) => {
                calls += 1;
                // Record one completes after a short write; record two is cut off.
                if (calls === 4) throw diskFull();
                return original(fd, data, offset, calls === 2 ? data.length - offset : 10);
            }) as any);
            logger.error('short');
            logger.error('cut off');
            write.restore();
            logger.error('after');
            const lines = readFileSync(file, 'utf8').trim().split('\n');
            expect(lines).to.have.length(3);
            expect(JSON.parse(lines[0]).msg).to.equal('short');
            expect(lines[1]).to.have.length(10);
            expect(JSON.parse(lines[2]).msg).to.equal('after');
        });

        for (const production of [true, false]) {
            it(`does not stop a ${production ? 'production' : 'development'} process with an unusable logs path or a full disk`, () => {
                const cases = [() => writeFileSync(join(directory, 'logs'), '')];
                if (existsSync('/dev/full')) cases.push(() => {
                    rmSync(join(directory, 'logs'));
                    mkdirSync(join(directory, 'logs'));
                    symlinkSync('/dev/full', join(directory, 'logs/error.log'));
                });
                const script = `const logger = require(${JSON.stringify(resolve(__dirname, 'logger.ts'))}).default;
                    logger.error('first', new Error('original failure')); logger.error('second');
                    setTimeout(() => logger.info('still running'), 20);`;
                for (const prepare of cases) {
                    prepare();
                    const child = spawnSync(process.execPath, ['--require', require.resolve('@swc-node/register'), '-e', script], {
                        cwd: directory, encoding: 'utf8',
                        env: { ...process.env, NODE_ENV: production ? 'production' : 'development', LOG_LEVEL: 'info' }
                    });
                    expect(child.status, child.stderr).to.equal(0);
                    expect(child.stdout).to.contain('original failure').and.contain('second').and.contain('still running');
                    expect(child.stdout.match(/Cannot write/g)).to.have.length(1);
                }
            });
        }
    });
});
